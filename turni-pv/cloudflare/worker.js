// Turni PV - server su Cloudflare Workers + D1.
// Stessa API del server Python (server/turni_server.py): l'app non cambia,
// basta mettere come server l'indirizzo https://turni-pv.<tuo-nome>.workers.dev
//
//   GET  /api/health                       -> {"ok": true}            (libero)
//   GET  /api/state                        -> turni, cambi, richieste (codice gruppo)
//   POST /api/requests                     -> chiede il cambio di un turno
//   POST /api/requests/<id>/cancel         -> annulla la propria richiesta
//   POST /api/requests/<id>/accept         -> prende il turno (atomico: vince il primo)
//   GET  /app/version.json, /app/<nome>.apk -> aggiornamenti dell'app, presi dal branch turni-pv-dist
//
// Il codice gruppo va nell'header X-Turni-Code e sta nel secret TURNI_CODE del Worker.

const MESI = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];
const MAX_BODY = 16 * 1024;
const SAFE_FILE = /^[A-Za-z0-9._-]+\.(apk|json)$/;
const DIST = "https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/turni-pv-dist/";

// Chi fa il turno adesso: cambio registrato, altrimenti cambio storico, altrimenti titolare.
const HOLDER = `COALESCE((SELECT new_holder FROM overrides WHERE shift_id = ?1),
  (SELECT CASE WHEN cam <> '' THEN cam ELSE tit END FROM turni WHERE id = ?1))`;
const BUMP = "UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k = 'rev'";

class ApiError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

function json(status, obj) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function sameText(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

async function authorized(req, env) {
  const code = env.TURNI_CODE || "";
  const ok = code !== "" && sameText(req.headers.get("X-Turni-Code") || "", code);
  if (!ok) await new Promise((r) => setTimeout(r, 1000)); // rallenta chi prova a indovinare
  return ok;
}

function newId() {
  const b = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_");
}

function labelFor(d1, d2) {
  const f = (s) => { const [, m, d] = s.split("-").map(Number); return `${d} ${MESI[m - 1]}`; };
  return `${f(d1)}-${f(d2)}`;
}

async function readBody(req) {
  const raw = await req.text();
  if (raw.length > MAX_BODY) throw new ApiError(413, "Richiesta troppo grande");
  let body;
  try { body = JSON.parse(raw || "{}"); } catch { throw new ApiError(400, "JSON non valido"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "JSON non valido");
  return body;
}

function requestRow(r) {
  const d = { id: r.id, shift_id: r.shift_id, shift_label: r.shift_label, mese: r.mese, from: r.from_name,
    status: r.status, created_at: r.created_at };
  for (const k of ["accepted_by", "accepted_at", "cancelled_at"]) if (r[k] !== null && r[k] !== undefined) d[k] = r[k];
  return d;
}

async function getState(db) {
  const [rev, persone, turni, overrides, reqs] = await db.batch([
    db.prepare("SELECT v FROM meta WHERE k = 'rev'"),
    db.prepare("SELECT nome FROM persone ORDER BY ordine"),
    db.prepare("SELECT * FROM turni ORDER BY d1"),
    db.prepare("SELECT * FROM overrides"),
    db.prepare("SELECT * FROM requests ORDER BY created_at DESC LIMIT 200"),
  ]);
  const ov = {};
  for (const r of overrides.results) {
    ov[r.shift_id] = { originalHolder: r.original_holder, newHolder: r.new_holder, from_request: r.from_request };
  }
  return {
    rev: parseInt(rev.results[0]?.v || "1", 10),
    persone: persone.results.map((r) => r.nome),
    turni: turni.results.map((r) => ({ mese: r.mese, tipo: r.tipo, d1: r.d1, d2: r.d2, tit: r.tit, cam: r.cam,
      fest: r.fest, proposta: !!r.proposta })),
    overrides: ov,
    requests: reqs.results.map(requestRow),
    server_time: Date.now(),
  };
}

const isPerson = async (db, name) =>
  !!name && !!(await db.prepare("SELECT 1 AS x FROM persone WHERE nome = ?").bind(name).first());

async function createRequest(db, body) {
  const shiftId = String(body.shift_id ?? ""), who = String(body.from ?? "");
  if (!(await isPerson(db, who))) throw new ApiError(400, "Persona sconosciuta");
  const t = await db.prepare("SELECT * FROM turni WHERE id = ?").bind(shiftId).first();
  if (!t) throw new ApiError(404, "Turno inesistente");
  const id = newId();
  // Inserimento condizionato: i controlli valgono anche se due richieste arrivano insieme.
  const [ins] = await db.batch([
    db.prepare(`INSERT INTO requests(id, shift_id, shift_label, mese, from_name, status, created_at)
      SELECT ?2, ?1, ?3, ?4, ?5, 'open', ?6
      WHERE ${HOLDER} = ?5
        AND NOT EXISTS (SELECT 1 FROM requests WHERE shift_id = ?1 AND status = 'open')`)
      .bind(shiftId, id, labelFor(t.d1, t.d2), t.mese, who, Date.now()),
    db.prepare(BUMP),
  ]);
  if (ins.meta.changes === 1) return { ok: true, id };
  const h = await db.prepare(`SELECT ${HOLDER} AS h`).bind(shiftId).first();
  if (h?.h !== who) throw new ApiError(409, "Questo turno non e tuo");
  throw new ApiError(409, "C'e gia una richiesta aperta per questo turno");
}

async function cancelRequest(db, rid, body) {
  const who = String(body.by ?? "");
  const [upd] = await db.batch([
    db.prepare("UPDATE requests SET status = 'cancelled', cancelled_at = ?3 WHERE id = ?1 AND status = 'open' AND from_name = ?2")
      .bind(rid, who, Date.now()),
    db.prepare(BUMP),
  ]);
  if (upd.meta.changes === 1) return { ok: true };
  const r = await db.prepare("SELECT * FROM requests WHERE id = ?").bind(rid).first();
  if (!r) throw new ApiError(404, "Richiesta inesistente");
  if (r.status !== "open") throw new ApiError(409, "La richiesta non e piu aperta");
  throw new ApiError(403, "Solo chi ha fatto la richiesta puo annullarla");
}

async function acceptRequest(db, rid, body) {
  const who = String(body.by ?? "");
  if (!(await isPerson(db, who))) throw new ApiError(400, "Persona sconosciuta");
  const now = Date.now();
  // Un solo batch = una sola transazione: il primo che accetta vince, gli altri trovano status != 'open'.
  const [ov, upd] = await db.batch([
    db.prepare(`INSERT OR REPLACE INTO overrides(shift_id, original_holder, new_holder, from_request)
      SELECT r.shift_id,
             COALESCE((SELECT new_holder FROM overrides WHERE shift_id = r.shift_id),
                      (SELECT CASE WHEN cam <> '' THEN cam ELSE tit END FROM turni WHERE id = r.shift_id),
                      r.from_name),
             ?2, r.id
      FROM requests r WHERE r.id = ?1 AND r.status = 'open' AND r.from_name <> ?2`).bind(rid, who),
    db.prepare("UPDATE requests SET status = 'accepted', accepted_by = ?2, accepted_at = ?3 WHERE id = ?1 AND status = 'open' AND from_name <> ?2")
      .bind(rid, who, now),
    db.prepare(BUMP),
  ]);
  const r = await db.prepare("SELECT * FROM requests WHERE id = ?").bind(rid).first();
  if (upd.meta.changes === 1) return { ok: true, shift_label: r.shift_label };
  if (!r) throw new ApiError(404, "Richiesta inesistente");
  if (r.status !== "open") throw new ApiError(409, "Questa richiesta non e piu disponibile");
  throw new ApiError(409, "Non puoi accettare la tua richiesta");
}

async function serveUpdate(name) {
  if (!SAFE_FILE.test(name)) return json(404, { error: "Non trovato" });
  const isJson = name.endsWith(".json");
  const up = await fetch(DIST + name, { cf: { cacheTtl: isJson ? 60 : 86400, cacheEverything: true } });
  if (!up.ok) return json(404, { error: "Non trovato" });
  return new Response(up.body, {
    headers: {
      "Content-Type": isJson ? "application/json" : "application/vnd.android.package-archive",
      "Cache-Control": isJson ? "no-store" : "public, max-age=86400",
    },
  });
}

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    try {
      if (req.method === "GET") {
        if (path === "/api/health") return json(200, { ok: true });
        if (path === "/api/state") {
          if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
          return json(200, await getState(env.DB));
        }
        if (path.startsWith("/app/")) return await serveUpdate(path.slice(5));
        return json(404, { error: "Non trovato" });
      }
      if (req.method === "POST") {
        if (!path.startsWith("/api/")) return json(404, { error: "Non trovato" });
        if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
        const body = await readBody(req);
        if (path === "/api/requests") return json(200, await createRequest(env.DB, body));
        const m = path.match(/^\/api\/requests\/([A-Za-z0-9_-]{1,64})\/(cancel|accept)$/);
        if (m) return json(200, await (m[2] === "cancel" ? cancelRequest : acceptRequest)(env.DB, m[1], body));
        return json(404, { error: "Non trovato" });
      }
      return json(405, { error: "Metodo non consentito" });
    } catch (e) {
      if (e instanceof ApiError) return json(e.status, { error: e.message });
      console.log("Errore:", e && e.stack || e);
      return json(500, { error: "Errore del server" });
    }
  },
};
