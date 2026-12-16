// Turni PV - server su Cloudflare Workers + D1.
//
//   GET  /api/health                        -> {"ok": true}             (libero)
//   GET  /api/state[?fino=AAAA-MM-GG]       -> turni, cambi, richieste, sequenza (codice gruppo)
//   POST /api/requests                      -> chiede il cambio di un turno (commento obbligatorio)
//   POST /api/requests/<id>/cancel          -> annulla la propria richiesta
//   POST /api/requests/<id>/accept          -> prende il turno (atomico: vince il primo)
//   POST /api/turni/<id>/prendi             -> prende un turno infrasettimanale libero
//   POST /api/admin                         -> verifica il codice impostazioni
//   POST /api/periodi                       -> aggiunge turni infrasettimanali (codice impostazioni)
//   POST /api/periodi/<id>/elimina          -> toglie i turni futuri di un periodo (codice impostazioni)
//   POST /api/turni/<id>/assegna            -> assegna o libera un turno infrasettimanale (codice impostazioni)
//   POST /api/rotazione                     -> nuova sequenza dei turni, da una data in poi (codice impostazioni)
//   GET  /app/version.json, /app/<nome>.apk -> aggiornamenti dell'app, dal branch turni-pv-dist
//
// Calendario perpetuo: i turni passati restano quelli salvati (tabella turni); dalla prima
// sequenza in poi (tabella rotazione) sono calcolati con la regola di calendario.js.
// Il codice gruppo va nell'header X-Turni-Code e sta nel secret TURNI_CODE del Worker.
// Le impostazioni (sequenza) richiedono anche il codice impostazioni, campo "admin" del corpo,
// che sta nel secret TURNI_ADMIN_CODE.

import { inviaPush } from "./push.js";
import { turniAssegnati, turniTra, turnoGenerato, toDate, ymd, addDays } from "./calendario.js";

const MESI = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];
const MAX_BODY = 16 * 1024;
const MAX_NOTA = 300;
const SAFE_FILE = /^[A-Za-z0-9._-]+\.(apk|json)$/;
const DATA = /^\d{4}-\d{2}-\d{2}$/;
const NOME = /^[\p{L}][\p{L} '.-]{0,29}$/u;
const EXTRA = /^x\d{4}-\d{2}-\d{2}$/;
const GIORNI = ["", "lun", "mar", "mer", "gio", "ven", "sab", "dom"];
const MESI_LUNGHI = ["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto", "Settembre",
  "Ottobre", "Novembre", "Dicembre"];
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

// ------------------------------------------------------------------ registro delle novità

const evento = (db, autore, testo) =>
  db.prepare("INSERT INTO eventi(ts, autore, testo) VALUES(?, ?, ?)").bind(Date.now(), autore || null, testo);
const quando = (t) => labelFor(t.d1, t.d2);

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

function extraRow(r) {
  const d2 = toDate(r.d2);
  return { id: r.id, d1: r.d1, d2: r.d2, tipo: "infrasettimanale", fest: "", tit: r.titolare || "", cam: "",
    libero: !r.titolare, periodo: r.periodo, motivo: r.motivo || "", proposta: false, mese: `${MESI_LUNGHI[d2.getUTCMonth()]} ${d2.getUTCFullYear()}` };
}

/** Il turno con questo id: infrasettimanale ("x" + data), salvato (passato) o calcolato. */
async function turnoDi(db, segs, d1) {
  if (EXTRA.test(d1)) {
    const r = await db.prepare("SELECT * FROM extra_turni WHERE id = ?").bind(d1).first();
    return r ? extraRow(r) : null;
  }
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

  const [rev, storici, overrides, reqs, extra, periodi, eventi, saldi] = await db.batch([
    db.prepare("SELECT v FROM meta WHERE k = 'rev'"),
    db.prepare("SELECT * FROM turni WHERE d1 < ? ORDER BY d1").bind(inizio),
    db.prepare("SELECT * FROM overrides"),
    db.prepare(`SELECT r.*, n.testo AS nota FROM requests r LEFT JOIN note_richieste n ON n.request_id = r.id
      ORDER BY r.created_at DESC LIMIT 200`),
    db.prepare(`SELECT e.*, p.nota AS motivo FROM extra_turni e LEFT JOIN periodi p ON p.id = e.periodo
      WHERE e.d1 <= ? ORDER BY e.d1`).bind(fino),
    db.prepare("SELECT * FROM periodi ORDER BY dal"),
    db.prepare("SELECT * FROM eventi ORDER BY id DESC LIMIT 50"),
    db.prepare("SELECT from_name, accepted_by, COUNT(*) AS n FROM requests WHERE status = 'accepted' GROUP BY from_name, accepted_by"),
  ]);
  const turni = storici.results.map((r) => ({ id: r.d1, mese: r.mese, tipo: r.tipo, d1: r.d1, d2: r.d2, tit: r.tit, cam: r.cam,
    fest: r.fest, proposta: false }));
  if (segs.length) turni.push(...turniAssegnati(segs, segs[0].dal, fino).map((t) => ({ id: t.d1, ...t })));
  turni.push(...extra.results.map(extraRow));
  turni.sort((a, b) => (a.d1 < b.d1 ? -1 : a.d1 > b.d1 ? 1 : a.id.length - b.id.length));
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
    periodi: periodi.results.map((p) => ({ id: p.id, dal: p.dal, al: p.al, giorno: p.giorno, nota: p.nota || "" })),
    eventi: eventi.results.map((e) => ({ id: e.id, ts: e.ts, autore: e.autore || "", testo: e.testo })),
    saldi: calcolaSaldi(saldi.results),
    server_time: Date.now(),
  };
}

/** Crediti e debiti tra due persone: ogni cambio accettato = chi cede deve un turno a chi lo prende.
 *  Gli scambi in senso opposto tra le stesse due persone si compensano. */
function calcolaSaldi(rows) {
  const netto = new Map();
  for (const r of rows) {
    const [a, b] = [r.from_name, r.accepted_by].sort();
    const k = a + "\u0000" + b;
    const segno = r.from_name === a ? 1 : -1; // positivo: a deve a b
    netto.set(k, (netto.get(k) || 0) + segno * r.n);
  }
  const out = [];
  for (const [k, v] of netto) {
    if (v === 0) continue;
    const [a, b] = k.split("\u0000");
    out.push(v > 0 ? { deve: a, a: b, turni: v } : { deve: b, a: a, turni: -v });
  }
  return out.sort((x, y) => y.turni - x.turni);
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
  if (t.libero) throw new ApiError(409, "Il turno e ancora libero: nessuno lo deve cedere");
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
  if (ins.meta.changes === 1) {
    await evento(db, who, `${who} chiede il cambio del turno ${quando(t)}: \u201C${nota}\u201D`).run();
    return { ok: true, id };
  }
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
  if (upd.meta.changes === 1) {
    const q = await db.prepare("SELECT shift_label FROM requests WHERE id = ?").bind(rid).first();
    await evento(db, who, `${who} ha annullato la richiesta di cambio del turno ${q.shift_label}`).run();
    return { ok: true };
  }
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
  if (upd.meta.changes === 1) {
    await evento(db, who, `${who} ha preso il turno ${r0.shift_label} al posto di ${r0.from_name}`).run();
    return { ok: true, shift_label: r0.shift_label };
  }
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
    evento(db, who, `Nuova sequenza dei turni dal ${labelFor(dal, dal).split("-")[0]}: ${ordine.join(", ")}`),
  ]);
  return { ok: true };
}

// ------------------------------------------------------------------ turni infrasettimanali

/** Aggiunge un periodo: un turno per ogni notte da "dal" ad "al" (giorno 0), oppure solo le notti di un giorno
 *  della settimana (1=lun ... 7=dom). Ogni turno va dalla sera di quel giorno al giorno dopo. */
async function addPeriodo(db, body) {
  const who = String(body.by ?? "");
  const segs = await segmenti(db);
  const persone = personeDa(segs, oggi());
  const dal = String(body.dal ?? ""), al = String(body.al ?? ""), giorno = Number(body.giorno);
  const nota = String(body.nota ?? "").trim().replace(/\s+/g, " ");
  if (!nota) throw new ApiError(400, "Scrivi la motivazione del periodo");
  if (nota.length > 30) throw new ApiError(400, "Motivazione troppo lunga (massimo 30 caratteri)");
  if (!DATA.test(dal) || !DATA.test(al) || isNaN(toDate(dal)) || isNaN(toDate(al))) throw new ApiError(400, "Date non valide");
  if (dal < oggi()) throw new ApiError(400, "Il periodo puo iniziare solo da oggi in poi");
  if (dal > ymd(addDays(toDate(oggi()), 365))) throw new ApiError(400, "Il periodo deve iniziare entro un anno da oggi");
  if (al < dal) throw new ApiError(400, "La fine viene prima dell'inizio");
  if (al > ymd(addDays(toDate(dal), 366))) throw new ApiError(400, "Periodo troppo lungo (massimo un anno)");
  if (!(Number.isInteger(giorno) && giorno >= 0 && giorno <= 7)) throw new ApiError(400, "Giorno non valido");
  const modo = body.assegnazione === "rotazione" ? "rotazione" : "liberi";
  const ordine = modo === "rotazione" ? (Array.isArray(body.ordine) && body.ordine.length ? body.ordine.map(String) : persone) : [];
  if (ordine.some((n) => !persone.includes(n))) throw new ApiError(400, "Nella rotazione c'e un nome che non e nella sequenza");
  // Niente doppioni: si salta un giorno gia coperto da un turno del calendario (weekend o festivo).
  const coperti = new Set();
  for (const t of turniTra(ymd(addDays(toDate(dal), -3)), ymd(addDays(toDate(al), 3)))) {
    for (let d = toDate(t.d1); ymd(d) < t.d2; d = addDays(d, 1)) coperti.add(ymd(d));
  }
  const date = [];
  for (let d = toDate(dal); ymd(d) <= al; d = addDays(d, 1)) {
    if ((giorno === 0 || ((d.getUTCDay() + 6) % 7) + 1 === giorno) && !coperti.has(ymd(d))) date.push(ymd(d));
  }
  if (!date.length) throw new ApiError(400, "Nel periodo scelto non c'e nessuna notte libera: sono gia tutte coperte");
  if (date.length > 120) throw new ApiError(400, "Troppi turni in una volta (massimo 120): accorcia il periodo");
  const pid = newId();
  const stmts = [db.prepare("INSERT INTO periodi(id, dal, al, giorno, nota, creato_da, creato_il) VALUES(?, ?, ?, ?, ?, ?, ?)")
    .bind(pid, dal, al, giorno, nota, who || null, Date.now())];
  date.forEach((d1, i) => stmts.push(
    db.prepare("INSERT OR IGNORE INTO extra_turni(id, periodo, d1, d2, titolare) VALUES(?, ?, ?, ?, ?)")
      .bind("x" + d1, pid, d1, ymd(addDays(toDate(d1), 1)), ordine.length ? ordine[i % ordine.length] : null)));
  const g = giorno ? `${GIORNI[giorno]}-${GIORNI[giorno % 7 + 1]}` : "ogni notte";
  stmts.push(db.prepare(BUMP), evento(db, who, `Aggiunti ${date.length} turni infrasettimanali (${g}) dal ${labelFor(dal, al).replace("-", " al ")}` +
    (ordine.length ? `, a rotazione: ${ordine.join(", ")}` : ": sono liberi, chi può se ne prenda uno o più") + (nota ? `. Motivo: ${nota}` : "")));
  await db.batch(stmts);
  return { ok: true, id: pid, turni: date.length };
}

/** Toglie i turni futuri di un periodo (quelli passati restano nello storico). */
async function delPeriodo(db, pid, body) {
  const who = String(body.by ?? "");
  const p = await db.prepare("SELECT * FROM periodi WHERE id = ?").bind(pid).first();
  if (!p) throw new ApiError(404, "Periodo inesistente");
  const g = oggi(), now = Date.now();
  const [, , del] = await db.batch([
    db.prepare(`UPDATE requests SET status = 'cancelled', cancelled_at = ?2 WHERE status = 'open'
      AND shift_id IN (SELECT id FROM extra_turni WHERE periodo = ?1 AND d1 >= ?3)`).bind(pid, now, g),
    db.prepare("DELETE FROM overrides WHERE shift_id IN (SELECT id FROM extra_turni WHERE periodo = ?1 AND d1 >= ?2)").bind(pid, g),
    db.prepare("DELETE FROM extra_turni WHERE periodo = ?1 AND d1 >= ?2").bind(pid, g),
    db.prepare("DELETE FROM periodi WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM extra_turni WHERE periodo = ?1)").bind(pid),
    db.prepare(BUMP),
  ]);
  await evento(db, who, `Tolti ${del.meta.changes} turni infrasettimanali del periodo ${labelFor(p.dal, p.al).replace("-", " – ")}`).run();
  return { ok: true, tolti: del.meta.changes };
}

/** Chiunque: prende un turno infrasettimanale ancora libero (vince il primo). */
async function prendiTurno(db, id, body) {
  const who = String(body.by ?? "");
  const segs = await segmenti(db);
  if (!isPerson(segs, who)) throw new ApiError(400, "Scegli prima chi sei");
  const t = await turnoDi(db, segs, id);
  if (!t || !EXTRA.test(id)) throw new ApiError(404, "Turno inesistente");
  if (t.d2 < oggi()) throw new ApiError(409, "Il turno e gia passato");
  const [upd] = await db.batch([
    db.prepare("UPDATE extra_turni SET titolare = ?2 WHERE id = ?1 AND titolare IS NULL").bind(id, who),
    db.prepare(BUMP),
  ]);
  if (upd.meta.changes !== 1) throw new ApiError(409, "Qualcuno l'ha gia preso");
  await evento(db, who, `${who} ha preso il turno infrasettimanale ${quando(t)}`).run();
  return { ok: true };
}

/** Amministratore: assegna un turno infrasettimanale a qualcuno, o lo rende libero (titolare ""). */
async function assegnaTurno(db, id, body) {
  const who = String(body.by ?? ""), tit = String(body.titolare ?? "");
  const segs = await segmenti(db);
  if (tit && !isPerson(segs, tit)) throw new ApiError(400, "Persona sconosciuta");
  const t = await turnoDi(db, segs, id);
  if (!t || !EXTRA.test(id)) throw new ApiError(404, "Turno inesistente");
  await db.batch([
    db.prepare("UPDATE requests SET status = 'cancelled', cancelled_at = ?2 WHERE status = 'open' AND shift_id = ?1").bind(id, Date.now()),
    db.prepare("DELETE FROM overrides WHERE shift_id = ?").bind(id),
    db.prepare("UPDATE extra_turni SET titolare = ?2 WHERE id = ?1").bind(id, tit || null),
    db.prepare(BUMP),
    evento(db, who, tit ? `Turno infrasettimanale ${quando(t)} assegnato a ${tit}` : `Il turno infrasettimanale ${quando(t)} è di nuovo libero`),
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

/** Pagina del link di invito: /invito#<codice gruppo>. Il codice sta dopo "#", quindi non arriva mai al server:
 *  lo legge solo il telefono, per comporre il link turnipv://config che collega l'app. */
const INVITO = `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Turni PV - invito</title>
<style>
body{margin:0;background:#f4f1ec;color:#211f1a;font:16px/1.5 system-ui,-apple-system,Roboto,sans-serif;padding:24px 18px}
.box{max-width:460px;margin:0 auto}
h1{font-family:ui-monospace,"Roboto Mono",monospace;font-size:1.4rem;margin:0 0 4px}
.sub{color:#6b6459;font-size:.9rem;margin:0 0 22px}
.step{background:#fff;border:1px solid #ddd6c8;border-radius:14px;padding:16px;margin-bottom:12px}
.n{display:inline-flex;width:26px;height:26px;border-radius:50%;background:#1f6f5c;color:#fff;font-weight:700;align-items:center;justify-content:center;margin-right:8px}
.step b{font-size:1rem}
.step p{color:#6b6459;font-size:.86rem;margin:8px 0 12px}
a.btn{display:block;text-align:center;text-decoration:none;font-weight:700;padding:13px;border-radius:10px;background:#1f6f5c;color:#fff}
a.btn.sec{background:#eae5db;color:#211f1a;border:1px solid #ddd6c8}
.err{background:#f6dcd8;color:#a3362b;border-radius:12px;padding:14px}
</style></head><body><div class="box">
<h1>Turni PV</h1><p class="sub">Calendario dei turni di famiglia</p>
<div id="ok" hidden>
<div class="step"><span class="n">1</span><b>Scarica l'app</b>
<p>Se l'hai gia installata salta questo passo. Se il telefono lo chiede, consenti l'installazione da questa fonte.</p>
<a class="btn sec" href="/app/turni-pv.apk">Scarica Turni PV</a></div>
<div class="step"><span class="n">2</span><b>Collega l'app</b>
<p>Tocca qui dopo averla installata: indirizzo e codice gruppo si compilano da soli.</p>
<a class="btn" id="link" href="#">Collega l'app</a></div>
</div>
<div class="err" id="ko" hidden>Il link non e completo: chiedi di nuovo il link di invito a chi te l'ha mandato.</div>
</div><script>
var c = decodeURIComponent(location.hash.slice(1) || "");
if (c) {
  document.getElementById("ok").hidden = false;
  document.getElementById("link").href = "turnipv://config?server=" + encodeURIComponent(location.origin) + "&code=" + encodeURIComponent(c);
} else document.getElementById("ko").hidden = false;
</script></body></html>`;

export default {
  async fetch(req, env, ctx) {
    const res = await route(req, env);
    // Dopo ogni modifica riuscita, la novita parte subito verso i telefoni (senza far aspettare chi l'ha fatta).
    if (req.method === "POST" && res.status === 200 && !new URL(req.url).pathname.endsWith("/api/admin") && ctx) {
      ctx.waitUntil(inviaPush(env).catch((e) => console.log("Push:", e && e.message)));
    }
    return res;
  },
};

async function route(req, env) {
    const url = new URL(req.url), path = url.pathname;
    try {
      if (req.method === "GET") {
        if (path === "/api/health") return json(200, { ok: true });
        if (path === "/api/state") {
          if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
          return json(200, await getState(env.DB, url));
        }
        if (path.startsWith("/app/")) return await serveUpdate(path.slice(5), url);
        if (path === "/invito") {
          return new Response(INVITO, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" } });
        }
        return json(404, { error: "Non trovato" });
      }
      if (req.method === "POST") {
        if (!path.startsWith("/api/")) return json(404, { error: "Non trovato" });
        if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
        const body = await readBody(req);
        if (path === "/api/requests") return json(200, await createRequest(env.DB, body));
        if (path === "/api/admin") { await checkAdmin(env, body); return json(200, { ok: true }); }
        if (path === "/api/rotazione") { await checkAdmin(env, body); return json(200, await setRotazione(env.DB, body)); }
        if (path === "/api/periodi") { await checkAdmin(env, body); return json(200, await addPeriodo(env.DB, body)); }
        let mm = path.match(/^\/api\/periodi\/([A-Za-z0-9_-]{1,64})\/elimina$/);
        if (mm) { await checkAdmin(env, body); return json(200, await delPeriodo(env.DB, mm[1], body)); }
        mm = path.match(/^\/api\/turni\/(x\d{4}-\d{2}-\d{2})\/(prendi|assegna)$/);
        if (mm && mm[2] === "prendi") return json(200, await prendiTurno(env.DB, mm[1], body));
        if (mm) { await checkAdmin(env, body); return json(200, await assegnaTurno(env.DB, mm[1], body)); }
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
}
