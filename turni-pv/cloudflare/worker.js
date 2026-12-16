// Turni PV - server su Cloudflare Workers + D1.
//
//   GET  /api/health                        -> {"ok": true}             (libero)
//   GET  /api/state[?fino=AAAA-MM-GG]       -> turni, cambi, richieste, sequenza (codice gruppo)
//   POST /api/requests                      -> chiede il cambio di un turno (commento obbligatorio)
//   POST /api/requests/<id>/cancel          -> annulla la propria richiesta
//   POST /api/requests/<id>/accept          -> prende il turno (atomico: vince il primo)
//   POST /api/admin                         -> verifica il codice impostazioni
//   POST /api/rotazione                     -> nuova sequenza dei turni, da una data in poi (codice impostazioni)
//   GET  /app/version.json, /app/<nome>.apk -> aggiornamenti dell'app, dal branch turni-pv-dist
//
// Calendario perpetuo: i turni passati restano quelli salvati (tabella turni); dalla prima
// sequenza in poi (tabella rotazione) sono calcolati con la regola di calendario.js.
// Il codice gruppo va nell'header X-Turni-Code e sta nel secret TURNI_CODE del Worker.
// Le impostazioni (sequenza) richiedono anche il codice impostazioni, campo "admin" del corpo,
// che sta nel secret TURNI_ADMIN_CODE.

import { turniAssegnati, turnoGenerato, toDate, ymd, addDays } from "./calendario.js";

const MESI = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];
const MAX_BODY = 16 * 1024;
const MAX_NOTA = 300;
const SAFE_FILE = /^[A-Za-z0-9._-]+\.(apk|json)$/;
const DATA = /^\d{4}-\d{2}-\d{2}$/;
const NOME = /^[\p{L}][\p{L} '.-]{0,29}$/u;
const DIST = "https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/turni-pv-dist/";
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

async function checkAdmin(env, body) {
  const code = env.TURNI_ADMIN_CODE || "";
  if (!code) throw new ApiError(403, "Codice impostazioni non configurato sul server");
  if (!sameText(String(body.admin ?? ""), code)) {
    await new Promise((r) => setTimeout(r, 1500));
    throw new ApiError(403, "Codice impostazioni errato");
  }
}

function newId() {
  const b = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_");
}

const oggi = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(new Date());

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
  if (r.nota) d.nota = r.nota;
  return d;
}

// ------------------------------------------------------------------ sequenza e turni

async function segmenti(db) {
  const { results } = await db.prepare("SELECT dal, ordine FROM rotazione ORDER BY dal").all();
  return results.map((r) => ({ dal: r.dal, ordine: JSON.parse(r.ordine) }));
}

/** Persone della sequenza in vigore oggi e di quelle già programmate dopo (l'ultima per prima). */
function personeDa(segs, giorno) {
  let attivo = 0;
  segs.forEach((s, i) => { if (s.dal <= giorno) attivo = i; });
  const out = [];
  for (let i = segs.length - 1; i >= attivo; i--) for (const n of segs[i].ordine) if (!out.includes(n)) out.push(n);
  return out;
}

/** Il turno che inizia in d1: salvato (passato) o calcolato. */
async function turnoDi(db, segs, d1) {
  if (!DATA.test(d1)) return null;
  if (!segs.length || d1 < segs[0].dal) {
    const t = await db.prepare("SELECT * FROM turni WHERE id = ?").bind(d1).first();
    return t ? { ...t, tit: t.cam || t.tit } : null;
  }
  return turnoGenerato(segs, d1);
}

async function getState(db, url) {
  const segs = await segmenti(db);
  const giorno = oggi();
  let fino = url.searchParams.get("fino");
  const minimo = ymd(addDays(toDate(giorno), 400)), massimo = ymd(addDays(toDate(giorno), 3660));
  if (!fino || !DATA.test(fino) || fino < minimo) fino = minimo;
  if (fino > massimo) fino = massimo;
  const inizio = segs.length ? segs[0].dal : "9999-12-31";

  const [rev, storici, overrides, reqs] = await db.batch([
    db.prepare("SELECT v FROM meta WHERE k = 'rev'"),
    db.prepare("SELECT * FROM turni WHERE d1 < ? ORDER BY d1").bind(inizio),
    db.prepare("SELECT * FROM overrides"),
    db.prepare(`SELECT r.*, n.testo AS nota FROM requests r LEFT JOIN note_richieste n ON n.request_id = r.id
      ORDER BY r.created_at DESC LIMIT 200`),
  ]);
  const turni = storici.results.map((r) => ({ mese: r.mese, tipo: r.tipo, d1: r.d1, d2: r.d2, tit: r.tit, cam: r.cam,
    fest: r.fest, proposta: false }));
  if (segs.length) turni.push(...turniAssegnati(segs, segs[0].dal, fino).map((t) => ({ ...t })));
  const ov = {};
  for (const r of overrides.results) {
    ov[r.shift_id] = { originalHolder: r.original_holder, newHolder: r.new_holder, from_request: r.from_request };
  }
  return {
    rev: parseInt(rev.results[0]?.v || "1", 10),
    persone: personeDa(segs, giorno),
    rotazione: segs,
    oggi: giorno,
    fino,
    turni,
    overrides: ov,
    requests: reqs.results.map(requestRow),
    server_time: Date.now(),
  };
}

const isPerson = (segs, name) => !!name && personeDa(segs, oggi()).includes(name);

// ------------------------------------------------------------------ richieste di cambio

async function createRequest(db, body) {
  const shiftId = String(body.shift_id ?? ""), who = String(body.from ?? "");
  const nota = String(body.nota ?? "").trim().replace(/\s+/g, " ");
  const segs = await segmenti(db);
  if (!isPerson(segs, who)) throw new ApiError(400, "Persona sconosciuta");
  if (!nota) throw new ApiError(400, "Scrivi un commento per la richiesta di cambio");
  if (nota.length > MAX_NOTA) throw new ApiError(400, `Commento troppo lungo (massimo ${MAX_NOTA} caratteri)`);
  const t = await turnoDi(db, segs, shiftId);
  if (!t) throw new ApiError(404, "Turno inesistente");
  if (t.d2 < oggi()) throw new ApiError(409, "Il turno e gia passato");
  const id = newId();
  // Inserimento condizionato: i controlli valgono anche se due richieste arrivano insieme.
  const [ins] = await db.batch([
    db.prepare(`INSERT INTO requests(id, shift_id, shift_label, mese, from_name, status, created_at)
      SELECT ?2, ?1, ?3, ?4, ?5, 'open', ?6
      WHERE COALESCE((SELECT new_holder FROM overrides WHERE shift_id = ?1), ?7) = ?5
        AND NOT EXISTS (SELECT 1 FROM requests WHERE shift_id = ?1 AND status = 'open')`)
      .bind(shiftId, id, labelFor(t.d1, t.d2), t.mese, who, Date.now(), t.tit),
    db.prepare("INSERT INTO note_richieste(request_id, testo) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM requests WHERE id = ?1)")
      .bind(id, nota),
    db.prepare(BUMP),
  ]);
  if (ins.meta.changes === 1) return { ok: true, id };
  const ov = await db.prepare("SELECT new_holder FROM overrides WHERE shift_id = ?").bind(shiftId).first();
  if ((ov ? ov.new_holder : t.tit) !== who) throw new ApiError(409, "Questo turno non e tuo");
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
  const segs = await segmenti(db);
  if (!isPerson(segs, who)) throw new ApiError(400, "Persona sconosciuta");
  const r0 = await db.prepare("SELECT * FROM requests WHERE id = ?").bind(rid).first();
  if (!r0) throw new ApiError(404, "Richiesta inesistente");
  const t = await turnoDi(db, segs, r0.shift_id);
  const now = Date.now();
  // Un solo batch = una sola transazione: il primo che accetta vince, gli altri trovano status != 'open'.
  const [, upd] = await db.batch([
    db.prepare(`INSERT OR REPLACE INTO overrides(shift_id, original_holder, new_holder, from_request)
      SELECT r.shift_id, COALESCE((SELECT new_holder FROM overrides WHERE shift_id = r.shift_id), ?3, r.from_name), ?2, r.id
      FROM requests r WHERE r.id = ?1 AND r.status = 'open' AND r.from_name <> ?2`).bind(rid, who, t ? t.tit : null),
    db.prepare("UPDATE requests SET status = 'accepted', accepted_by = ?2, accepted_at = ?3 WHERE id = ?1 AND status = 'open' AND from_name <> ?2")
      .bind(rid, who, now),
    db.prepare(BUMP),
  ]);
  if (upd.meta.changes === 1) return { ok: true, shift_label: r0.shift_label };
  const r = await db.prepare("SELECT status FROM requests WHERE id = ?").bind(rid).first();
  if (r.status !== "open") throw new ApiError(409, "Questa richiesta non e piu disponibile");
  throw new ApiError(409, "Non puoi accettare la tua richiesta");
}

// ------------------------------------------------------------------ sequenza dei turni

async function setRotazione(db, body) {
  const who = String(body.by ?? "");
  const dal = String(body.dal ?? "");
  const segs = await segmenti(db);
  if (!isPerson(segs, who)) throw new ApiError(400, "Scegli prima chi sei");
  if (!DATA.test(dal) || isNaN(toDate(dal))) throw new ApiError(400, "Data non valida");
  if (dal < oggi()) throw new ApiError(400, "La nuova sequenza puo partire solo da oggi in poi");
  if (!Array.isArray(body.ordine)) throw new ApiError(400, "Sequenza non valida");
  const ordine = body.ordine.map((n) => String(n ?? "").trim().replace(/\s+/g, " "));
  if (ordine.length < 2 || ordine.length > 12) throw new ApiError(400, "Servono da 2 a 12 persone");
  if (ordine.some((n) => !NOME.test(n))) throw new ApiError(400, "Nome non valido (solo lettere, massimo 30 caratteri)");
  if (new Set(ordine.map((n) => n.toLowerCase())).size !== ordine.length) throw new ApiError(400, "Un nome compare due volte");
  await db.batch([
    db.prepare("DELETE FROM rotazione WHERE dal > ?").bind(dal),
    db.prepare("INSERT OR REPLACE INTO rotazione(dal, ordine, creato_da, creato_il) VALUES(?, ?, ?, ?)")
      .bind(dal, JSON.stringify(ordine), who, Date.now()),
    db.prepare(BUMP),
  ]);
  return { ok: true };
}

// ------------------------------------------------------------------ aggiornamenti dell'app

async function serveUpdate(name, url) {
  if (!SAFE_FILE.test(name)) return json(404, { error: "Non trovato" });
  if (name === "turni-pv.apk") {
    // Indirizzo fisso per la prima installazione: rimanda all'ultima versione pubblicata.
    // I file con il numero di versione non cambiano mai, quindi la cache lunga vale solo per loro.
    const v = await fetch(DIST + "version.json", { cf: { cacheTtl: 60, cacheEverything: true } });
    const apk = v.ok ? (await v.json().catch(() => ({}))).apk : null;
    if (!apk || !SAFE_FILE.test(apk) || apk === name) return json(404, { error: "Non trovato" });
    return Response.redirect(new URL("/app/" + apk, url).toString(), 302);
  }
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
    const url = new URL(req.url), path = url.pathname;
    try {
      if (req.method === "GET") {
        if (path === "/api/health") return json(200, { ok: true });
        if (path === "/api/state") {
          if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
          return json(200, await getState(env.DB, url));
        }
        if (path.startsWith("/app/")) return await serveUpdate(path.slice(5), url);
        return json(404, { error: "Non trovato" });
      }
      if (req.method === "POST") {
        if (!path.startsWith("/api/")) return json(404, { error: "Non trovato" });
        if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
        const body = await readBody(req);
        if (path === "/api/requests") return json(200, await createRequest(env.DB, body));
        if (path === "/api/admin") { await checkAdmin(env, body); return json(200, { ok: true }); }
        if (path === "/api/rotazione") { await checkAdmin(env, body); return json(200, await setRotazione(env.DB, body)); }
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
