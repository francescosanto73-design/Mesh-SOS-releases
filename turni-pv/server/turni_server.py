#!/usr/bin/env python3
"""Turni PV - servizio per l'app Android.

Solo libreria standard di Python 3 (nessuna dipendenza da installare).
Gira come processo separato, su una porta sua: non tocca Mesh SOS.

Cosa offre:
  GET  /api/health                      -> {"ok": true}           (libero)
  GET  /api/state                       -> turni, cambi, richieste (codice gruppo)
  POST /api/requests                    -> chiede il cambio di un turno
  POST /api/requests/<id>/cancel        -> annulla la propria richiesta
  POST /api/requests/<id>/accept        -> prende il turno (atomico: vince il primo)
  GET  /app/version.json, /app/<nome>.apk -> aggiornamenti dell'app  (libero)

Il codice gruppo va nell'header  X-Turni-Code.

Configurazione (variabili d'ambiente, vedi turni-pv.env):
  TURNI_PORT        porta TCP (default 8787)
  TURNI_CODE        codice gruppo condiviso tra i colleghi (obbligatorio)
  TURNI_DATA_DIR    cartella con turni.db e seed.json (default ./data)
  TURNI_UPDATES_DIR cartella con version.json e gli APK (default ./updates)
"""
import hmac
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("TURNI_PORT", "8787"))
CODE = os.environ.get("TURNI_CODE", "")
DATA_DIR = os.environ.get("TURNI_DATA_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "data"))
UPDATES_DIR = os.environ.get("TURNI_UPDATES_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "updates"))
DB_PATH = os.path.join(DATA_DIR, "turni.db")
SEED_PATH = os.path.join(DATA_DIR, "seed.json")

MAX_BODY = 16 * 1024
write_lock = threading.Lock()

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS persone(nome TEXT PRIMARY KEY, ordine INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS turni(
  id TEXT PRIMARY KEY, mese TEXT NOT NULL, tipo TEXT NOT NULL, d1 TEXT NOT NULL, d2 TEXT NOT NULL,
  tit TEXT NOT NULL, cam TEXT NOT NULL DEFAULT '', fest TEXT NOT NULL DEFAULT '', proposta INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS overrides(
  shift_id TEXT PRIMARY KEY, original_holder TEXT NOT NULL, new_holder TEXT NOT NULL, from_request TEXT);
CREATE TABLE IF NOT EXISTS requests(
  id TEXT PRIMARY KEY, shift_id TEXT NOT NULL, shift_label TEXT NOT NULL, mese TEXT NOT NULL,
  from_name TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
  accepted_by TEXT, accepted_at INTEGER, cancelled_at INTEGER);
CREATE INDEX IF NOT EXISTS requests_created ON requests(created_at DESC);
"""

MESI = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"]


def now_ms():
    return int(time.time() * 1000)


def connect():
    con = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA busy_timeout=10000")
    return con


def init_db():
    os.makedirs(DATA_DIR, exist_ok=True)
    con = connect()
    con.executescript(SCHEMA)
    if con.execute("SELECT v FROM meta WHERE k='rev'").fetchone() is None:
        con.execute("INSERT INTO meta(k,v) VALUES('rev','1')")
    empty = con.execute("SELECT COUNT(*) FROM turni").fetchone()[0] == 0
    if empty and os.path.exists(SEED_PATH):
        import_seed(con, SEED_PATH)
        print(f"Importati i dati iniziali da {SEED_PATH}", flush=True)
    con.close()


def import_seed(con, path):
    with open(path, encoding="utf-8") as f:
        seed = json.load(f)
    con.execute("BEGIN IMMEDIATE")
    try:
        for i, nome in enumerate(seed.get("persone", [])):
            con.execute("INSERT OR REPLACE INTO persone(nome, ordine) VALUES(?,?)", (nome, i))
        for t in seed.get("turni", []):
            con.execute(
                "INSERT OR REPLACE INTO turni(id,mese,tipo,d1,d2,tit,cam,fest,proposta) VALUES(?,?,?,?,?,?,?,?,?)",
                (t["d1"], t["mese"], t["tipo"], t["d1"], t["d2"], t["tit"], t.get("cam", ""),
                 t.get("fest", ""), 1 if t.get("proposta") else 0))
        for o in seed.get("overrides", []):
            con.execute(
                "INSERT OR REPLACE INTO overrides(shift_id,original_holder,new_holder,from_request) VALUES(?,?,?,?)",
                (o["shift_id"], o["original_holder"], o["new_holder"], o.get("from_request")))
        for r in seed.get("requests", []):
            con.execute(
                "INSERT OR REPLACE INTO requests(id,shift_id,shift_label,mese,from_name,status,created_at,"
                "accepted_by,accepted_at,cancelled_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (r["id"], r["shift_id"], r["shift_label"], r["mese"], r["from"], r["status"], r["created_at"],
                 r.get("accepted_by"), r.get("accepted_at"), r.get("cancelled_at")))
        bump_rev(con)
        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise


def bump_rev(con):
    con.execute("UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k='rev'")


def request_row(r):
    d = {"id": r["id"], "shift_id": r["shift_id"], "shift_label": r["shift_label"], "mese": r["mese"],
         "from": r["from_name"], "status": r["status"], "created_at": r["created_at"]}
    for k in ("accepted_by", "accepted_at", "cancelled_at"):
        if r[k] is not None:
            d[k] = r[k]
    return d


def holder(con, shift_id):
    """Chi fa il turno adesso: cambio registrato nell'app, altrimenti cambio storico, altrimenti titolare."""
    o = con.execute("SELECT new_holder FROM overrides WHERE shift_id=?", (shift_id,)).fetchone()
    if o:
        return o["new_holder"]
    t = con.execute("SELECT tit, cam FROM turni WHERE id=?", (shift_id,)).fetchone()
    if not t:
        return None
    return t["cam"] or t["tit"]


def get_state(con):
    rev = int(con.execute("SELECT v FROM meta WHERE k='rev'").fetchone()[0])
    persone = [r["nome"] for r in con.execute("SELECT nome FROM persone ORDER BY ordine")]
    turni = [{"mese": r["mese"], "tipo": r["tipo"], "d1": r["d1"], "d2": r["d2"], "tit": r["tit"],
              "cam": r["cam"], "fest": r["fest"], "proposta": bool(r["proposta"])}
             for r in con.execute("SELECT * FROM turni ORDER BY d1")]
    overrides = {r["shift_id"]: {"originalHolder": r["original_holder"], "newHolder": r["new_holder"],
                                 "from_request": r["from_request"]}
                 for r in con.execute("SELECT * FROM overrides")}
    reqs = [request_row(r) for r in con.execute("SELECT * FROM requests ORDER BY created_at DESC LIMIT 200")]
    return {"rev": rev, "persone": persone, "turni": turni, "overrides": overrides, "requests": reqs,
            "server_time": now_ms()}


def label_for(d1, d2):
    def f(s):
        y, m, d = (int(x) for x in s.split("-"))
        return f"{d} {MESI[m - 1]}"
    return f"{f(d1)}-{f(d2)}"


class ApiError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status = status
        self.msg = msg


def is_person(con, name):
    return bool(name) and con.execute("SELECT 1 FROM persone WHERE nome=?", (name,)).fetchone() is not None


def create_request(con, body):
    shift_id = str(body.get("shift_id", ""))
    who = str(body.get("from", ""))
    with write_lock:
        con.execute("BEGIN IMMEDIATE")
        try:
            if not is_person(con, who):
                raise ApiError(400, "Persona sconosciuta")
            t = con.execute("SELECT * FROM turni WHERE id=?", (shift_id,)).fetchone()
            if not t:
                raise ApiError(404, "Turno inesistente")
            if holder(con, shift_id) != who:
                raise ApiError(409, "Questo turno non e tuo")
            if con.execute("SELECT 1 FROM requests WHERE shift_id=? AND status='open'", (shift_id,)).fetchone():
                raise ApiError(409, "C'e gia una richiesta aperta per questo turno")
            rid = secrets.token_urlsafe(12)
            con.execute(
                "INSERT INTO requests(id,shift_id,shift_label,mese,from_name,status,created_at) "
                "VALUES(?,?,?,?,?,'open',?)",
                (rid, shift_id, label_for(t["d1"], t["d2"]), t["mese"], who, now_ms()))
            bump_rev(con)
            con.execute("COMMIT")
        except Exception:
            con.execute("ROLLBACK")
            raise
    return {"ok": True, "id": rid}


def cancel_request(con, rid, body):
    who = str(body.get("by", ""))
    with write_lock:
        con.execute("BEGIN IMMEDIATE")
        try:
            r = con.execute("SELECT * FROM requests WHERE id=?", (rid,)).fetchone()
            if not r:
                raise ApiError(404, "Richiesta inesistente")
            if r["status"] != "open":
                raise ApiError(409, "La richiesta non e piu aperta")
            if r["from_name"] != who:
                raise ApiError(403, "Solo chi ha fatto la richiesta puo annullarla")
            con.execute("UPDATE requests SET status='cancelled', cancelled_at=? WHERE id=?", (now_ms(), rid))
            bump_rev(con)
            con.execute("COMMIT")
        except Exception:
            con.execute("ROLLBACK")
            raise
    return {"ok": True}


def accept_request(con, rid, body):
    who = str(body.get("by", ""))
    with write_lock:
        con.execute("BEGIN IMMEDIATE")
        try:
            if not is_person(con, who):
                raise ApiError(400, "Persona sconosciuta")
            r = con.execute("SELECT * FROM requests WHERE id=?", (rid,)).fetchone()
            if not r:
                raise ApiError(404, "Richiesta inesistente")
            if r["status"] != "open":
                raise ApiError(409, "Questa richiesta non e piu disponibile")
            if r["from_name"] == who:
                raise ApiError(409, "Non puoi accettare la tua richiesta")
            original = holder(con, r["shift_id"]) or r["from_name"]
            con.execute("UPDATE requests SET status='accepted', accepted_by=?, accepted_at=? WHERE id=?",
                        (who, now_ms(), rid))
            con.execute(
                "INSERT OR REPLACE INTO overrides(shift_id,original_holder,new_holder,from_request) VALUES(?,?,?,?)",
                (r["shift_id"], original, who, rid))
            bump_rev(con)
            con.execute("COMMIT")
        except Exception:
            con.execute("ROLLBACK")
            raise
    return {"ok": True, "shift_label": r["shift_label"]}


SAFE_FILE = re.compile(r"^[A-Za-z0-9._-]+\.(apk|json)$")


class Handler(BaseHTTPRequestHandler):
    server_version = "TurniPV/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stdout.write("%s %s\n" % (self.address_string(), fmt % args))
        sys.stdout.flush()

    def send_json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        if not CODE:
            return False
        got = self.headers.get("X-Turni-Code", "")
        ok = hmac.compare_digest(got.encode("utf-8"), CODE.encode("utf-8"))
        if not ok:
            time.sleep(1.0)  # rallenta chi prova a indovinare il codice
        return ok

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise ApiError(413, "Richiesta troppo grande")
        raw = self.rfile.read(n) if n else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            raise ApiError(400, "JSON non valido")
        if not isinstance(body, dict):
            raise ApiError(400, "JSON non valido")
        return body

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        try:
            if path == "/api/health":
                return self.send_json(200, {"ok": True})
            if path == "/api/state":
                if not self.authorized():
                    return self.send_json(401, {"error": "Codice gruppo errato"})
                con = connect()
                try:
                    return self.send_json(200, get_state(con))
                finally:
                    con.close()
            if path.startswith("/app/"):
                return self.serve_update(path[len("/app/"):])
            return self.send_json(404, {"error": "Non trovato"})
        except Exception as e:  # pragma: no cover
            print("Errore:", repr(e), flush=True)
            return self.send_json(500, {"error": "Errore del server"})

    def serve_update(self, name):
        if not SAFE_FILE.match(name):
            return self.send_json(404, {"error": "Non trovato"})
        fp = os.path.join(UPDATES_DIR, name)
        if not os.path.isfile(fp):
            return self.send_json(404, {"error": "Non trovato"})
        size = os.path.getsize(fp)
        ctype = "application/vnd.android.package-archive" if name.endswith(".apk") else "application/json"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store" if name.endswith(".json") else "public, max-age=86400")
        self.end_headers()
        with open(fp, "rb") as f:
            while True:
                chunk = f.read(64 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        try:
            if not path.startswith("/api/"):
                return self.send_json(404, {"error": "Non trovato"})
            if not self.authorized():
                return self.send_json(401, {"error": "Codice gruppo errato"})
            body = self.read_body()
            con = connect()
            try:
                if path == "/api/requests":
                    return self.send_json(200, create_request(con, body))
                m = re.fullmatch(r"/api/requests/([A-Za-z0-9_-]{1,64})/(cancel|accept)", path)
                if m:
                    rid, action = m.groups()
                    fn = cancel_request if action == "cancel" else accept_request
                    return self.send_json(200, fn(con, rid, body))
                return self.send_json(404, {"error": "Non trovato"})
            finally:
                con.close()
        except ApiError as e:
            return self.send_json(e.status, {"error": e.msg})
        except Exception as e:  # pragma: no cover
            print("Errore:", repr(e), flush=True)
            return self.send_json(500, {"error": "Errore del server"})


def main():
    if not CODE:
        print("ERRORE: manca TURNI_CODE (il codice gruppo). Vedi turni-pv.env", file=sys.stderr)
        sys.exit(1)
    os.makedirs(UPDATES_DIR, exist_ok=True)
    init_db()
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    srv.daemon_threads = True
    print(f"Turni PV in ascolto sulla porta {PORT}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
