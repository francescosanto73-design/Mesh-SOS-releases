// Turni PV - server su Cloudflare Workers + D1.
//
//   GET  /api/health                        -> {"ok": true}             (libero)
//   GET  /api/state[?fino=AAAA-MM-GG]       -> turni, cambi, richieste, sequenza (codice gruppo)
//   POST /api/requests                      -> chiede il cambio di un turno (commento obbligatorio)
//   POST /api/requests/<id>/cancel          -> annulla la propria richiesta
//   POST /api/requests/<id>/accept          -> prende il turno (atomico: vince il primo)
//   POST /api/turni/<id>/prendi             -> prende un turno infrasettimanale libero
//   POST /api/admin                         -> verifica il codice impostazioni
//   POST /api/cambi/azzera                  -> (amministratore) cancella tutti i cambi
//   POST /api/novita/azzera                 -> (amministratore) cancella tutte le novita
//   POST /api/periodi                       -> aggiunge turni infrasettimanali (codice impostazioni)
//   POST /api/periodi/<id>/elimina          -> toglie i turni futuri di un periodo (codice impostazioni)
//   POST /api/turni/<id>/assegna            -> assegna o libera un turno infrasettimanale (codice impostazioni)
//   POST /api/rotazione                     -> nuova sequenza dei turni, da una data in poi (codice impostazioni)
//   GET  /app/version.json, /app/<nome>.apk -> aggiornamenti dell'app, dal branch turni-pv-dist
//   GET  /c/#<codice gruppo>                -> pagina "solo calendario" (installabile, con notifiche web)
//   GET  /api/web/chiave, /api/web/notifiche; POST /api/web/iscrivi, /api/web/disiscrivi (codice gruppo)
//
// Calendario perpetuo: i turni passati restano quelli salvati (tabella turni); dalla prima
// sequenza in poi (tabella rotazione) sono calcolati con la regola di calendario.js.
// Il codice gruppo va nell'header X-Turni-Code e sta nel secret TURNI_CODE del Worker.
// Le impostazioni (sequenza) richiedono anche il codice impostazioni, campo "admin" del corpo,
// che sta nel secret TURNI_ADMIN_CODE.

import { inviaPush } from "./push.js";
import { chiavePubblica, iscrivi, disiscrivi, svegliaWeb } from "./webpush.js";
import { ICON_192, ICON_512 } from "./icone.js";
import PAGINA from "./pagina.html";
import SW from "./sw.txt";
import { turniAssegnati, turniTra, turnoGenerato, venerdiFestivi, festivita, toDate, ymd, addDays } from "./calendario.js";

const MESI = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];
const MAX_BODY = 16 * 1024;
const MAX_NOTA = 300;
const SAFE_FILE = /^[A-Za-z0-9._-]+\.(apk|json)$/;
const DATA = /^\d{4}-\d{2}-\d{2}$/;
// Profilo di chi gestisce il calendario senza fare turni: nome riservato, mai nella sequenza.
const ADMIN = "Amministratore";
const NOME = /^[\p{L}][\p{L} '.-]{0,29}$/u;
// Turni aggiunti: x<data>; i turni di supporto su una notte gia coperta hanno un suffisso (x<data>-2, -3...).
const EXTRA = /^x\d{4}-\d{2}-\d{2}(-\d{1,2})?$/;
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
/** Crediti e debiti si azzerano ogni 1° gennaio: contano i cambi accettati da mezzanotte (ora italiana) del 1° gennaio. */
const inizioAnno = () => Date.UTC(Number(oggi().slice(0, 4)), 0, 1) - 3600000; // a gennaio l'Italia e a UTC+1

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
/** Avviso personale: solo "per" ne riceve la notifica (va nello stesso batch, subito dopo l'evento). */
const eventoPer = (db, autore, per, testo) => [
  evento(db, autore, testo),
  db.prepare("INSERT INTO eventi_per(evento_id, per) VALUES(last_insert_rowid(), ?)").bind(per),
];

// ------------------------------------------------------------------ sequenza e turni

async function segmenti(db) {
  const [rot, ris] = await db.batch([
    db.prepare("SELECT dal, ordine FROM rotazione ORDER BY dal"),
    db.prepare("SELECT nome FROM riserve ORDER BY creato_il, nome"),
  ]);
  const segs = rot.results.map((r) => ({ dal: r.dal, ordine: JSON.parse(r.ordine) }));
  segs.riserve = ris.results.map((r) => r.nome); // persone di riserva: fuori dalla sequenza
  return segs;
}
/** Chi puo avere turni: la sequenza in vigore piu le persone di riserva. */
function tuttiDa(segs, giorno) {
  const out = personeDa(segs, giorno);
  for (const n of segs.riserve || []) if (!out.includes(n)) out.push(n);
  return out;
}

/** Persone della sequenza in vigore oggi e di quelle già programmate dopo (l'ultima per prima). */
function personeDa(segs, giorno) {
  let attivo = 0;
  segs.forEach((s, i) => { if (s.dal <= giorno) attivo = i; });
  const out = [];
  for (let i = segs.length - 1; i >= attivo; i--) for (const n of segs[i].ordine) if (!out.includes(n)) out.push(n);
  return out;
}

const VENERDI = "venerdi";
function extraRow(r) {
  const d2 = toDate(r.d2);
  if (r.periodo === VENERDI && !r.motivo) r = { ...r, motivo: `Notte dopo ${festivita(+r.d1.slice(0, 4)).get(r.d1) || "festa"}` };
  return { id: r.id, d1: r.d1, d2: r.d2, tipo: "infrasettimanale", fest: "", tit: r.titolare || "", cam: "",
    libero: !r.titolare, periodo: r.periodo, motivo: r.motivo || "", proposto_da: r.proposto_da || "", proposta: false,
    // Volontario: aggiunto da chi lo fa (proposta approvata) o infrasettimanale libero preso dal calendario.
    // Notte del venerdì festivo (20:00 -> 12:00 del sabato): turno normale, mai volontario.
    venerdi: r.periodo === VENERDI,
    volontario: r.periodo !== VENERDI && !!(r.proposto_da || r.volontario), supporto: /^x\d{4}-\d{2}-\d{2}-\d+$/.test(r.id), mese: `${MESI_LUNGHI[d2.getUTCMonth()]} ${d2.getUTCFullYear()}` };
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

  const [rev, storici, overrides, reqs, extra, periodi, eventi, saldi, proposte, rest, chat] = await db.batch([
    db.prepare("SELECT v FROM meta WHERE k = 'rev'"),
    db.prepare("SELECT * FROM turni WHERE d1 < ? ORDER BY d1").bind(inizio),
    db.prepare("SELECT * FROM overrides"),
    db.prepare(`SELECT r.*, n.testo AS nota FROM requests r LEFT JOIN note_richieste n ON n.request_id = r.id
      ORDER BY r.created_at DESC LIMIT 200`),
    db.prepare(`SELECT e.*, COALESCE(p.nota, q.nota) AS motivo, q.chi AS proposto_da, v.shift_id IS NOT NULL AS volontario FROM extra_turni e
      LEFT JOIN periodi p ON p.id = e.periodo LEFT JOIN proposte q ON 'proposta:' || q.id = e.periodo
      LEFT JOIN volontari v ON v.shift_id = e.id
      WHERE e.d1 <= ? ORDER BY e.d1`).bind(fino),
    db.prepare("SELECT * FROM periodi ORDER BY dal"),
    db.prepare("SELECT e.*, p.per FROM eventi e LEFT JOIN eventi_per p ON p.evento_id = e.id ORDER BY e.id DESC LIMIT 60"),
    db.prepare(`SELECT from_name, accepted_by, COUNT(*) AS n FROM requests WHERE status = 'accepted' AND accepted_at >= ? ${NON_VOLONTARI}
      GROUP BY from_name, accepted_by`).bind(inizioAnno()),
    db.prepare("SELECT * FROM proposte WHERE stato = 'attesa' OR creato_il > ? ORDER BY d1 DESC LIMIT 60").bind(Date.now() - 90 * 86400000),
    db.prepare("SELECT * FROM restituzioni WHERE stato = 'attesa' OR creato_il > ? ORDER BY creato_il DESC LIMIT 60").bind(Date.now() - 30 * 86400000),
    db.prepare(`${CHAT_SEL} ORDER BY c.id DESC LIMIT ${CHAT_PAGINA}`),
  ]);
  const jolly = new Set((segs.riserve || []).filter((n) => !personeDa(segs, giorno).includes(n)));
  // Notti dei venerdì festivi: turni liberi a parte, creati la prima volta che compaiono nel calendario.
  if (segs.length) {
    const ids = new Set(extra.results.map((r) => r.id));
    const nuove = venerdiFestivi(segs[0].dal > giorno ? segs[0].dal : ymd(addDays(toDate(giorno), -7)), fino).filter((v) => !ids.has("x" + v.d1));
    if (nuove.length) {
      await db.batch(nuove.map((v) => db.prepare("INSERT OR IGNORE INTO extra_turni(id, periodo, d1, d2, titolare) VALUES(?, ?, ?, ?, NULL)")
        .bind("x" + v.d1, VENERDI, v.d1, v.d2)));
      for (const v of nuove) extra.results.push({ id: "x" + v.d1, periodo: VENERDI, d1: v.d1, d2: v.d2, titolare: null });
    }
  }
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
    persone: tuttiDa(segs, giorno),
    riserve: (segs.riserve || []).filter((n) => !personeDa(segs, giorno).includes(n)),
    rotazione: segs,
    oggi: giorno,
    fino,
    turni,
    overrides: ov,
    requests: reqs.results.map(requestRow),
    proposte: proposte.results.map((q) => ({ id: q.id, d1: q.d1, d2: q.d2, chi: q.chi, nota: q.nota, stato: q.stato,
      deciso_da: q.deciso_da || "", creato_il: q.creato_il })),
    periodi: periodi.results.map((p) => ({ id: p.id, dal: p.dal, al: p.al, giorno: p.giorno, nota: p.nota || "" })),
    // Le app vecchie leggono solo "eventi": gli avvisi personali stanno a parte, cosi non li notificano a tutti.
    eventi: eventi.results.filter((e) => !e.per).slice(0, 50).map((e) => ({ id: e.id, ts: e.ts, autore: e.autore || "", testo: e.testo })),
    avvisi: eventi.results.filter((e) => e.per).map((e) => ({ id: e.id, ts: e.ts, autore: e.autore || "", per: e.per, testo: e.testo })),
    restituzioni: rest.results.map((q) => ({ id: q.id, shift_id: q.shift_id, shift_label: q.shift_label, da: q.da, a: q.a,
      stato: q.stato, creato_il: q.creato_il })),
    // Le persone di riserva (jolly) non maturano crediti e chi sostituiscono non ha debiti verso di loro:
    // il turno passa semplicemente a loro (nel riepilogo conta per chi lo fa davvero).
    saldi: calcolaSaldi(saldi.results.filter((r) => !jolly.has(r.from_name) && !jolly.has(r.accepted_by))),
    chat: chat.results.reverse().map(msgRow),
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

const isPerson = (segs, name) => !!name && tuttiDa(segs, oggi()).includes(name);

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
    await db.batch([evento(db, who, `${who} chiede il cambio del turno ${quando(t)}: \u201C${nota}\u201D`),
      ...chatAuto(db, who, `\u{1F504} ${who} chiede il cambio del turno ${quando(t)}: \u201C${nota}\u201D`)]);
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
    await db.batch([evento(db, who, `${who} ha preso il turno ${r0.shift_label} al posto di ${r0.from_name}`),
      ...chatAuto(db, who, `\u2705 ${who} ha preso il turno ${r0.shift_label} al posto di ${r0.from_name}`)]);
    return { ok: true, shift_label: r0.shift_label };
  }
  const r = await db.prepare("SELECT status FROM requests WHERE id = ?").bind(rid).first();
  if (r.status !== "open") throw new ApiError(409, "Questa richiesta non e piu disponibile");
  throw new ApiError(409, "Non puoi accettare la tua richiesta");
}

/** Chi gestisce i turni (con il codice delle impostazioni) registra un cambio gia deciso: il turno passa a "nuovo".
 *  Conta nel saldo come un cambio accettato; un'eventuale richiesta aperta su quel turno viene chiusa. */
async function cambioGestore(db, id, body) {
  const who = String(body.by ?? "") || ADMIN, nuovo = String(body.nuovo ?? "");
  const nota = String(body.nota ?? "").trim().replace(/\s+/g, " ");
  if (nota.length > MAX_NOTA) throw new ApiError(400, `Commento troppo lungo (massimo ${MAX_NOTA} caratteri)`);
  const segs = await segmenti(db);
  if (!isPerson(segs, nuovo)) throw new ApiError(400, "Scegli a chi passa il turno");
  const t = await turnoDi(db, segs, id);
  if (!t) throw new ApiError(404, "Turno inesistente");
  if (t.d2 < ymd(addDays(toDate(oggi()), -60))) throw new ApiError(409, "Si possono correggere solo i turni degli ultimi 60 giorni");
  if (t.libero) throw new ApiError(409, "Il turno e libero: assegnalo invece di cambiarlo");
  const ov = await db.prepare("SELECT new_holder FROM overrides WHERE shift_id = ?").bind(id).first();
  const prima = ov ? ov.new_holder : t.tit;
  if (!prima) throw new ApiError(409, "Il turno non ha un titolare");
  if (prima === nuovo) throw new ApiError(409, `Il turno e gia di ${nuovo}`);
  const aperta = await db.prepare("SELECT * FROM requests WHERE shift_id = ? AND status = 'open'").bind(id).first();
  const now = Date.now(), lab = labelFor(t.d1, t.d2);
  const usaAperta = aperta && aperta.from_name === prima;
  const rid = usaAperta ? aperta.id : newId();
  const stmts = [];
  if (aperta && !usaAperta) stmts.push(db.prepare("UPDATE requests SET status = 'cancelled', cancelled_at = ?2 WHERE id = ?1 AND status = 'open'").bind(aperta.id, now));
  if (usaAperta) {
    stmts.push(db.prepare("UPDATE requests SET status = 'accepted', accepted_by = ?2, accepted_at = ?3 WHERE id = ?1").bind(rid, nuovo, now));
  } else {
    stmts.push(db.prepare(`INSERT INTO requests(id, shift_id, shift_label, mese, from_name, status, created_at, accepted_by, accepted_at)
      VALUES(?1, ?2, ?3, ?4, ?5, 'accepted', ?6, ?7, ?6)`).bind(rid, id, lab, t.mese, prima, now, nuovo));
    if (nota) stmts.push(db.prepare("INSERT INTO note_richieste(request_id, testo) VALUES(?, ?)").bind(rid, nota));
  }
  stmts.push(
    db.prepare("INSERT OR REPLACE INTO overrides(shift_id, original_holder, new_holder, from_request) VALUES(?, ?, ?, ?)").bind(id, prima, nuovo, rid),
    db.prepare(BUMP),
    evento(db, who, `${who === ADMIN ? "L'amministratore" : who} ha registrato un cambio: il turno ${lab} passa da ${prima} a ${nuovo}` +
      (nota ? `: \u201C${nota}\u201D` : "")),
  );
  await db.batch(stmts);
  return { ok: true, prima, nuovo };
}

// ------------------------------------------------------------------ chat di gruppo

const CHAT_PAGINA = 100, MAX_MSG = 1000;
const msgRow = (m) => ({ id: m.id, ts: m.ts, autore: m.autore, testo: m.testo, ...(m.auto ? { auto: 1 } : {}) });
const CHAT_SEL = "SELECT c.*, a.id IS NOT NULL AS auto FROM chat c LEFT JOIN chat_auto a ON a.id = c.id";
/** Messaggio automatico in chat (richieste di cambio e cambi accettati): parte anche la sua notifica. */
function chatAuto(db, autore, testo) {
  return [
    db.prepare("INSERT INTO chat(ts, autore, testo) VALUES(?, ?, ?)").bind(Date.now(), autore, testo),
    db.prepare("INSERT INTO chat_auto(id) VALUES(last_insert_rowid())"),
  ];
}

/** Messaggi: ?dopo=<id> quelli nuovi, ?prima=<id> i 100 precedenti (per scorrere indietro). */
async function leggiChat(db, url) {
  const dopo = Number(url.searchParams.get("dopo")), prima = Number(url.searchParams.get("prima"));
  if (Number.isInteger(dopo) && dopo >= 0 && url.searchParams.has("dopo")) {
    const { results } = await db.prepare(`${CHAT_SEL} WHERE c.id > ? ORDER BY c.id LIMIT ${CHAT_PAGINA * 2}`).bind(dopo).all();
    return { messaggi: results.map(msgRow) };
  }
  const lim = Number.isInteger(prima) && prima > 0 ? prima : Number.MAX_SAFE_INTEGER;
  const { results } = await db.prepare(`${CHAT_SEL} WHERE c.id < ? ORDER BY c.id DESC LIMIT ${CHAT_PAGINA}`).bind(lim).all();
  return { messaggi: results.reverse().map(msgRow), altri: results.length === CHAT_PAGINA };
}

async function scriviChat(db, body) {
  const who = String(body.by ?? "");
  const testo = String(body.testo ?? "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const segs = await segmenti(db);
  if (who !== ADMIN && !isPerson(segs, who)) throw new ApiError(400, "Scegli prima chi sei");
  if (!testo) throw new ApiError(400, "Scrivi un messaggio");
  if (testo.length > MAX_MSG) throw new ApiError(400, `Messaggio troppo lungo (massimo ${MAX_MSG} caratteri)`);
  const r = await db.prepare("INSERT INTO chat(ts, autore, testo) VALUES(?, ?, ?)").bind(Date.now(), who, testo).run();
  return { ok: true, id: r.meta.last_row_id };
}

/** Amministratore: cancella tutti i cambi (richieste, cambi accettati, restituzioni e i messaggi automatici in chat).
 *  Prima ne fa una copia nelle tabelle riserva_* dello stesso database. Crediti e debiti tornano a zero. */
async function azzeraCambi(db) {
  const T = ["requests", "overrides", "note_richieste", "restituzioni"];
  const [n] = await db.batch([
    db.prepare("SELECT (SELECT COUNT(*) FROM requests) AS richieste, (SELECT COUNT(*) FROM overrides) AS cambi"),
    ...[...T, "chat", "chat_auto"].flatMap((t) => [db.prepare(`DROP TABLE IF EXISTS riserva_${t}`), db.prepare(`CREATE TABLE riserva_${t} AS SELECT * FROM ${t}`)]),
  ]);
  await db.batch([
    ...T.map((t) => db.prepare(`DELETE FROM ${t}`)),
    db.prepare("DELETE FROM chat WHERE id IN (SELECT id FROM chat_auto)"),
    db.prepare("DELETE FROM chat_auto"),
    db.prepare(BUMP),
  ]);
  return { ok: true, ...n.results[0] };
}

// I cambi sui turni volontari (aggiunti con una proposta, anche di supporto, o infrasettimanali presi dal calendario)
// non creano crediti ne debiti.
const NON_VOLONTARI = `AND shift_id NOT IN (SELECT id FROM extra_turni WHERE periodo LIKE 'proposta:%')
  AND shift_id NOT IN (SELECT shift_id FROM volontari)`;

// ------------------------------------------------------------------ restituzione dei turni

/** Saldo tra due persone (positivo: "deve" deve turni ad "a"), senza le persone di riserva. */
async function debito(db, segs, deve, a) {
  const jolly = new Set((segs.riserve || []).filter((n) => !personeDa(segs, oggi()).includes(n)));
  if (jolly.has(deve) || jolly.has(a)) return 0;
  const { results } = await db.prepare(`SELECT from_name, accepted_by, COUNT(*) AS n FROM requests WHERE status = 'accepted' AND accepted_at >= ?3 ${NON_VOLONTARI}
    AND ((from_name = ?1 AND accepted_by = ?2) OR (from_name = ?2 AND accepted_by = ?1)) GROUP BY from_name, accepted_by`).bind(deve, a, inizioAnno()).all();
  return results.reduce((s, r) => s + (r.from_name === deve ? r.n : -r.n), 0);
}
const titolareDi = async (db, t, id) => {
  const ov = await db.prepare("SELECT new_holder FROM overrides WHERE shift_id = ?").bind(id).first();
  return ov ? ov.new_holder : t.tit;
};

/** Chi ha un credito chiede a chi gli deve un turno di prendere questo suo turno. Avviso solo al debitore. */
async function chiediRestituzione(db, body) {
  const da = String(body.by ?? ""), a = String(body.a ?? ""), id = String(body.shift_id ?? "");
  const segs = await segmenti(db);
  if (!isPerson(segs, da) || !isPerson(segs, a) || da === a) throw new ApiError(400, "Persona sconosciuta");
  const t = await turnoDi(db, segs, id);
  if (!t) throw new ApiError(404, "Turno inesistente");
  if (t.d1 < oggi()) throw new ApiError(409, "Il turno e gia iniziato");
  if ((await titolareDi(db, t, id)) !== da) throw new ApiError(409, "Questo turno non e tuo");
  const deve = await debito(db, segs, a, da);
  const attesa = await db.prepare("SELECT COUNT(*) AS n FROM restituzioni WHERE stato = 'attesa' AND da = ? AND a = ?").bind(da, a).first("n");
  if (deve <= 0) throw new ApiError(409, `${a} non ti deve turni`);
  if (attesa >= deve) throw new ApiError(409, `Hai gia chiesto a ${a} tutti i turni che ti deve`);
  if (await db.prepare("SELECT 1 FROM restituzioni WHERE stato = 'attesa' AND shift_id = ?").bind(id).first())
    throw new ApiError(409, "Per questo turno c'e gia una richiesta di restituzione");
  if (await db.prepare("SELECT 1 FROM requests WHERE status = 'open' AND shift_id = ?").bind(id).first())
    throw new ApiError(409, "Per questo turno c'e gia una richiesta di cambio aperta: annullala prima");
  const rid = newId(), lab = labelFor(t.d1, t.d2);
  await db.batch([
    db.prepare("INSERT INTO restituzioni(id, shift_id, shift_label, mese, da, a, stato, creato_il) VALUES(?, ?, ?, ?, ?, ?, 'attesa', ?)")
      .bind(rid, id, lab, t.mese, da, a, Date.now()),
    db.prepare(BUMP),
    ...eventoPer(db, da, a, `${da} ti chiede la restituzione di un turno: prendere il suo turno ${lab}. Apri l'app per accettare o rifiutare.`),
  ]);
  return { ok: true, id: rid };
}

async function decidiRestituzione(db, rid, azione, body) {
  const who = String(body.by ?? "");
  const q = await db.prepare("SELECT * FROM restituzioni WHERE id = ?").bind(rid).first();
  if (!q) throw new ApiError(404, "Richiesta inesistente");
  if (q.stato !== "attesa") throw new ApiError(409, "La richiesta e gia stata decisa");
  const now = Date.now();
  const chiudi = (stato) => db.prepare("UPDATE restituzioni SET stato = ?2, deciso_il = ?3 WHERE id = ?1 AND stato = 'attesa'").bind(rid, stato, now);
  if (azione === "annulla") {
    if (who !== q.da) throw new ApiError(403, "Solo chi l'ha chiesta puo ritirarla");
    await db.batch([chiudi("annullata"), db.prepare(BUMP), ...eventoPer(db, who, q.a, `${q.da} ha ritirato la richiesta di restituzione del turno ${q.shift_label}`)]);
    return { ok: true };
  }
  if (who !== q.a) throw new ApiError(403, "Solo chi deve il turno puo rispondere");
  if (azione === "rifiuta") {
    await db.batch([chiudi("rifiutata"), db.prepare(BUMP), ...eventoPer(db, who, q.da, `${q.a} non può restituirti il turno ${q.shift_label}`)]);
    return { ok: true };
  }
  // accetta: il turno passa al debitore, come un cambio accettato (in senso opposto: il debito si riduce di uno).
  const segs = await segmenti(db);
  const t = await turnoDi(db, segs, q.shift_id);
  if (!t || t.d1 < oggi()) { await db.batch([chiudi("scaduta"), db.prepare(BUMP)]); throw new ApiError(409, "Il turno e gia iniziato"); }
  if ((await titolareDi(db, t, q.shift_id)) !== q.da) {
    await db.batch([chiudi("scaduta"), db.prepare(BUMP)]);
    throw new ApiError(409, `Il turno non e piu di ${q.da}`);
  }
  if ((await debito(db, segs, q.a, q.da)) <= 0) {
    await db.batch([chiudi("scaduta"), db.prepare(BUMP)]);
    throw new ApiError(409, `Non devi piu turni a ${q.da} (i saldi si azzerano ogni 1° gennaio)`);
  }
  const cid = newId();
  const [upd] = await db.batch([
    chiudi("accettata"),
    db.prepare("UPDATE requests SET status = 'cancelled', cancelled_at = ?2 WHERE shift_id = ?1 AND status = 'open'").bind(q.shift_id, now),
    db.prepare(`INSERT INTO requests(id, shift_id, shift_label, mese, from_name, status, created_at, accepted_by, accepted_at)
      VALUES(?1, ?2, ?3, ?4, ?5, 'accepted', ?6, ?7, ?6)`).bind(cid, q.shift_id, q.shift_label, q.mese, q.da, now, q.a),
    db.prepare("INSERT INTO note_richieste(request_id, testo) VALUES(?, ?)").bind(cid, "Restituzione di un turno"),
    db.prepare("INSERT OR REPLACE INTO overrides(shift_id, original_holder, new_holder, from_request) VALUES(?, ?, ?, ?)").bind(q.shift_id, q.da, q.a, cid),
    db.prepare(BUMP),
    evento(db, who, `${q.a} restituisce un turno a ${q.da}: prende il turno ${q.shift_label} al posto di ${q.da}`),
    ...chatAuto(db, q.a, `\u2705 ${q.a} restituisce un turno a ${q.da}: prende il turno ${q.shift_label} al posto di ${q.da}`),
  ]);
  return { ok: true, changes: upd.meta.changes };
}

// ------------------------------------------------------------------ sequenza dei turni

/** Amministratore: aggiunge o toglie una persona di riserva (non entra nella sequenza). */
async function setRiserva(db, body) {
  const who = String(body.by ?? "") || ADMIN, azione = String(body.azione ?? "");
  const nome = String(body.nome ?? "").trim().replace(/\s+/g, " ");
  const segs = await segmenti(db);
  if (azione === "togli") {
    const del = await db.prepare("DELETE FROM riserve WHERE nome = ?").bind(nome).run();
    if (!del.meta.changes) throw new ApiError(404, "Non e tra le persone di riserva");
    await db.batch([db.prepare(BUMP), evento(db, who, `${nome} non e piu tra le persone di riserva`)]);
    return { ok: true };
  }
  if (azione !== "aggiungi") throw new ApiError(400, "Azione non valida");
  if (!NOME.test(nome)) throw new ApiError(400, "Nome non valido (solo lettere, massimo 30 caratteri)");
  if (nome.toLowerCase() === ADMIN.toLowerCase()) throw new ApiError(400, `"${ADMIN}" e un profilo riservato`);
  if (tuttiDa(segs, oggi()).some((n) => n.toLowerCase() === nome.toLowerCase())) throw new ApiError(409, `${nome} c'e gia`);
  if ((segs.riserve || []).length >= 12) throw new ApiError(400, "Massimo 12 persone di riserva");
  await db.batch([
    db.prepare("INSERT INTO riserve(nome, creato_da, creato_il) VALUES(?, ?, ?)").bind(nome, who, Date.now()),
    db.prepare(BUMP),
    evento(db, who, `${nome} e tra le persone di riserva: non e nella sequenza, ma puo coprire turni`),
  ]);
  return { ok: true };
}

async function setRotazione(db, body) {
  const who = String(body.by ?? "");
  const dal = String(body.dal ?? "");
  const segs = await segmenti(db);
  if (who !== ADMIN && !isPerson(segs, who)) throw new ApiError(400, "Scegli prima chi sei");
  if (!DATA.test(dal) || isNaN(toDate(dal))) throw new ApiError(400, "Data non valida");
  if (dal < oggi()) throw new ApiError(400, "La nuova sequenza puo partire solo da oggi in poi");
  if (!Array.isArray(body.ordine)) throw new ApiError(400, "Sequenza non valida");
  const ordine = body.ordine.map((n) => String(n ?? "").trim().replace(/\s+/g, " "));
  if (ordine.length < 2 || ordine.length > 12) throw new ApiError(400, "Servono da 2 a 12 persone");
  if (ordine.some((n) => !NOME.test(n))) throw new ApiError(400, "Nome non valido (solo lettere, massimo 30 caratteri)");
  if (ordine.some((n) => n.toLowerCase() === ADMIN.toLowerCase())) throw new ApiError(400, `"${ADMIN}" e un profilo riservato: non fa turni`);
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
 *  della settimana (1=lun ... 7=dom). Ogni turno va dalle 20:00 di quel giorno alle 20:00 del giorno dopo (giorno di ferie). */
async function addPeriodo(db, body) {
  const who = String(body.by ?? "");
  const segs = await segmenti(db);
  const persone = tuttiDa(segs, oggi()); // anche le persone di riserva, se scelte
  const dal = String(body.dal ?? ""), al = String(body.al ?? ""), giorno = Number(body.giorno);
  const nota = String(body.nota ?? "").trim().replace(/\s+/g, " ");
  if (!nota) throw new ApiError(400, "Scrivi la motivazione del periodo");
  if (nota.length > MAX_NOTA) throw new ApiError(400, `Motivazione troppo lunga (massimo ${MAX_NOTA} caratteri)`);
  if (!DATA.test(dal) || !DATA.test(al) || isNaN(toDate(dal)) || isNaN(toDate(al))) throw new ApiError(400, "Date non valide");
  if (dal < oggi()) throw new ApiError(400, "Il periodo puo iniziare solo da oggi in poi");
  if (dal > ymd(addDays(toDate(oggi()), 365))) throw new ApiError(400, "Il periodo deve iniziare entro un anno da oggi");
  if (al < dal) throw new ApiError(400, "La fine viene prima dell'inizio");
  if (al > ymd(addDays(toDate(dal), 366))) throw new ApiError(400, "Periodo troppo lungo (massimo un anno)");
  if (!(Number.isInteger(giorno) && giorno >= 0 && giorno <= 7)) throw new ApiError(400, "Giorno non valido");
  const modo = body.assegnazione === "rotazione" ? "rotazione" : "liberi";
  const ordine = modo === "rotazione" ? (Array.isArray(body.ordine) && body.ordine.length ? body.ordine.map(String) : personeDa(segs, oggi())) : [];
  if (ordine.some((n) => !persone.includes(n))) throw new ApiError(400, "Nella rotazione c'e un nome che non e nella sequenza");
  // Niente doppioni: si salta un giorno gia coperto da un turno del calendario (weekend o festivo).
  const coperti = new Set();
  for (const t of turniTra(ymd(addDays(toDate(dal), -3)), ymd(addDays(toDate(al), 3)))) {
    for (let d = toDate(t.d1); ymd(d) < t.d2; d = addDays(d, 1)) coperti.add(ymd(d));
  }
  // ... e un giorno che ha gia un turno infrasettimanale (di un altro periodo o di una proposta approvata).
  const gia = await db.prepare("SELECT d1 FROM extra_turni WHERE d1 BETWEEN ? AND ?").bind(dal, al).all();
  for (const x of gia.results) coperti.add(x.d1);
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
  const fine = ymd(addDays(toDate(al), 1)); // ultimo giorno di ferie (l'ultimo turno finisce alle 20:00)
  stmts.push(db.prepare(BUMP), evento(db, who, `${date.length === 1 ? "Aggiunto 1 turno infrasettimanale" : `Aggiunti ${date.length} turni infrasettimanali`} (${g}) per le ferie dal ${labelFor(ymd(addDays(toDate(dal), 1)), dal).split("-")[0]} al ${labelFor(fine, fine).split("-")[0]}` +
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
  await evento(db, who, `Tolti ${del.meta.changes} turni infrasettimanali del periodo di ferie dal ${labelFor(ymd(addDays(toDate(p.dal), 1)), p.dal).split("-")[0]} al ${labelFor(ymd(addDays(toDate(p.al), 1)), ymd(addDays(toDate(p.al), 1))).split("-")[0]}`).run();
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
    db.prepare("INSERT OR IGNORE INTO volontari(shift_id) SELECT ?1 WHERE EXISTS (SELECT 1 FROM extra_turni WHERE id = ?1 AND titolare = ?2 AND periodo <> 'venerdi')").bind(id, who),
    db.prepare(BUMP),
  ]);
  if (upd.meta.changes !== 1) throw new ApiError(409, "Qualcuno l'ha gia preso");
  await evento(db, who, `${who} ha preso ${t.venerdi ? "la notte libera" : "il turno infrasettimanale"} ${quando(t)}`).run();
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
    db.prepare("DELETE FROM volontari WHERE shift_id = ?").bind(id), // assegnato da chi gestisce: non e volontario
    db.prepare(BUMP),
    evento(db, who, tit ? `Turno infrasettimanale ${quando(t)} assegnato a ${tit}` : `Il turno infrasettimanale ${quando(t)} è di nuovo libero`),
  ]);
  return { ok: true };
}

// ------------------------------------------------------------------ proposte di turno

/** Chi ha gia il turno di quella notte (calendario o infrasettimanale), o null se la notte e scoperta. */
async function notteCoperta(db, segs, d) {
  for (const t of turniTra(ymd(addDays(toDate(d), -3)), ymd(addDays(toDate(d), 1)))) {
    if (t.d1 <= d && d < t.d2) { const g = await turnoDi(db, segs, t.id || t.d1); return g ? `il turno ${quando(g)}` : "un altro turno"; }
  }
  const s = await db.prepare("SELECT d1, d2 FROM turni WHERE d1 <= ?1 AND d2 > ?1").bind(d).first();
  if (s && segs.length && d < segs[0].dal) return `il turno ${quando(s)}`;
  const x = await db.prepare("SELECT * FROM extra_turni WHERE d1 = ?").bind(d).first();
  if (x) return `il turno infrasettimanale ${quando(x)}` + (x.titolare ? ` di ${x.titolare}` : " (libero: prendilo dal calendario)");
  return null;
}

/** Chiunque: propone di aggiungere un turno per una notte scoperta. Vale solo dopo l'ok dell'amministratore. */
async function proponiTurno(db, body) {
  const who = String(body.by ?? "");
  const segs = await segmenti(db);
  if (!isPerson(segs, who)) throw new ApiError(400, "Scegli prima chi sei");
  const d1 = String(body.d1 ?? "");
  if (!DATA.test(d1) || isNaN(toDate(d1))) throw new ApiError(400, "Data non valida");
  const nota = String(body.nota ?? "").trim().replace(/\s+/g, " ");
  if (!nota) throw new ApiError(400, "Scrivi la motivazione");
  if (nota.length > MAX_NOTA) throw new ApiError(400, `Motivazione troppo lunga (massimo ${MAX_NOTA} caratteri)`);
  const g = oggi();
  if (d1 < ymd(addDays(toDate(g), -60))) throw new ApiError(400, "Si possono aggiungere turni fino a 60 giorni fa");
  if (d1 > ymd(addDays(toDate(g), 365))) throw new ApiError(400, "Si possono aggiungere turni fino a un anno da oggi");
  // Anche su una notte gia coperta: diventa un turno di supporto (volontario), accanto a quello che c'e.
  const occupata = await notteCoperta(db, segs, d1);
  const dop = await db.prepare("SELECT chi FROM proposte WHERE d1 = ? AND stato = 'attesa' AND chi = ?").bind(d1, who).first();
  if (dop) throw new ApiError(409, "Hai gia una proposta in attesa per quella notte");
  const gia = await db.prepare(`SELECT 1 FROM extra_turni e JOIN proposte q ON 'proposta:' || q.id = e.periodo
    WHERE e.d1 = ? AND q.chi = ?`).bind(d1, who).first();
  if (gia) throw new ApiError(409, "Per quella notte hai gia un turno aggiunto");
  const id = newId(), d2 = ymd(addDays(toDate(d1), 1));
  await db.batch([
    db.prepare("INSERT INTO proposte(id, d1, d2, chi, nota, stato, creato_il) VALUES(?, ?, ?, ?, ?, 'attesa', ?)")
      .bind(id, d1, d2, who, nota, Date.now()),
    db.prepare(BUMP),
    evento(db, who, `${who} chiede di aggiungere un suo turno${occupata ? " di supporto" : ""} per la notte ${labelFor(d1, d2)}: \u201C${nota}\u201D. Serve l'ok dell'amministratore.`),
  ]);
  return { ok: true, id };
}

async function proposta(db, id) {
  const q = await db.prepare("SELECT * FROM proposte WHERE id = ?").bind(id).first();
  if (!q) throw new ApiError(404, "Proposta inesistente");
  return q;
}

/** Chi l'ha fatta: ritira la proposta finche e in attesa. */
async function annullaProposta(db, id, body) {
  const who = String(body.by ?? "");
  const q = await proposta(db, id);
  if (q.chi !== who) throw new ApiError(403, "Puoi ritirare solo le tue proposte");
  const [u] = await db.batch([
    db.prepare("UPDATE proposte SET stato = 'annullata', deciso_il = ? WHERE id = ? AND stato = 'attesa'").bind(Date.now(), id),
    db.prepare(BUMP),
  ]);
  if (u.meta.changes !== 1) throw new ApiError(409, "La proposta e gia stata decisa");
  await evento(db, who, `${who} ha ritirato la proposta di turno per la notte ${labelFor(q.d1, q.d2)}`).run();
  return { ok: true };
}

/** Amministratore: approva (il turno entra nel calendario, a nome di chi l'ha proposto), rifiuta, o toglie un turno approvato. */
async function decidiProposta(db, id, esito, body) {
  const who = String(body.by ?? "");
  const segs = await segmenti(db);
  const q = await proposta(db, id), lab = labelFor(q.d1, q.d2), now = Date.now();
  if (esito === "approva") {
    if (q.stato !== "attesa") throw new ApiError(409, "La proposta e gia stata decisa");
    // Notte libera: x<data>. Notte gia coperta: turno di supporto con il primo suffisso libero (x<data>-2, -3...).
    const occupata = await notteCoperta(db, segs, q.d1);
    const { results: usati } = await db.prepare("SELECT id FROM extra_turni WHERE d1 = ?").bind(q.d1).all();
    let xid = "x" + q.d1;
    if (occupata || usati.some((r) => r.id === xid)) {
      let n = 2; while (usati.some((r) => r.id === `x${q.d1}-${n}`)) n++;
      xid = `x${q.d1}-${n}`;
    }
    const [u] = await db.batch([
      db.prepare("UPDATE proposte SET stato = 'approvata', deciso_da = ?, deciso_il = ? WHERE id = ? AND stato = 'attesa'").bind(who || null, now, id),
      db.prepare("INSERT OR IGNORE INTO extra_turni(id, periodo, d1, d2, titolare) VALUES(?, ?, ?, ?, ?)")
        .bind(xid, "proposta:" + id, q.d1, q.d2, q.chi),
      db.prepare(BUMP),
      evento(db, who, `Approvato: turno ${xid.includes("-", 11) ? "di supporto " : ""}di ${q.chi} per la notte ${lab} (\u201C${q.nota}\u201D)`),
    ]);
    if (u.meta.changes !== 1) throw new ApiError(409, "La proposta e gia stata decisa");
  } else if (esito === "rifiuta") {
    const [u] = await db.batch([
      db.prepare("UPDATE proposte SET stato = 'rifiutata', deciso_da = ?, deciso_il = ? WHERE id = ? AND stato = 'attesa'").bind(who || null, now, id),
      db.prepare(BUMP),
    ]);
    if (u.meta.changes !== 1) throw new ApiError(409, "La proposta e gia stata decisa");
    await evento(db, who, `Non approvato: turno di ${q.chi} per la notte ${lab}`).run();
  } else {
    if (q.stato !== "approvata") throw new ApiError(409, "Si puo togliere solo un turno approvato");
    const per = "proposta:" + id;
    const xid = (await db.prepare("SELECT id FROM extra_turni WHERE periodo = ?").bind(per).first("id")) || "x" + q.d1;
    await db.batch([
      db.prepare("UPDATE requests SET status = 'cancelled', cancelled_at = ?2 WHERE status = 'open' AND shift_id = ?1").bind(xid, now),
      db.prepare("DELETE FROM overrides WHERE shift_id = ? AND EXISTS (SELECT 1 FROM extra_turni WHERE id = ? AND periodo = ?)").bind(xid, xid, per),
      db.prepare("DELETE FROM extra_turni WHERE id = ? AND periodo = ?").bind(xid, per),
      db.prepare("UPDATE proposte SET stato = 'tolta', deciso_da = ?, deciso_il = ? WHERE id = ?").bind(who || null, now, id),
      db.prepare(BUMP),
      evento(db, who, `Tolto dal calendario il turno di ${q.chi} per la notte ${lab}`),
    ]);
  }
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
<p>Tocca qui dopo averla installata: l'app si collega da sola e ti chiede chi sei.</p>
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

/** Pagina "solo calendario": novita per tutti da mostrare nella notifica, e il promemoria del proprio turno
 *  (dalle 17 alle 24, per il turno che inizia domani). */
async function notificheWeb(db, url) {
  const dopo = Number(url.searchParams.get("dopo")) || 0, per = String(url.searchParams.get("per") || "");
  const { results } = await db.prepare(`SELECT e.id, e.autore, e.testo FROM eventi e LEFT JOIN eventi_per p ON p.evento_id = e.id
    WHERE e.id > ? AND p.per IS NULL ORDER BY e.id DESC LIMIT 5`).bind(dopo).all();
  const max = await db.prepare("SELECT MAX(id) AS m FROM eventi").first("m");
  const out = { eventi: results.reverse().filter((e) => !per || e.autore !== per), max: max || dopo, promemoria: null };
  if (per && oraRoma() >= 17) out.promemoria = (await turniDiDomani(db)).find((t) => t.chi === per) || null;
  return out;
}
const oraRoma = () => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Rome", hour: "2-digit", hourCycle: "h23" }).format(new Date()));

/** Turni che iniziano domani, con chi li fa davvero (cambi compresi) e il testo del promemoria. */
async function turniDiDomani(db) {
  const domani = ymd(addDays(toDate(oggi()), 1));
  const st = await getState(db, new URL("https://x/"));
  const WDL = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
  const MS = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];
  const g = (s) => { const d = toDate(s); return `${WDL[d.getUTCDay()]} ${d.getUTCDate()} ${MS[d.getUTCMonth()]}`; };
  return st.turni.filter((t) => t.d1 === domani).map((t) => {
    const ov = st.overrides[t.id];
    const chi = (ov ? ov.newHolder : t.cam) || t.tit || "";
    const inizio = t.tipo === "s/d" && !t.anticipo ? "12:00" : "20:00", fine = t.venerdi ? "12:00" : "20:00";
    return { id: `${t.id}:${chi}`, chi, testo: `Turno dalle ${inizio} di ${g(t.d1)} alle ${fine} di ${g(t.d2)}.` };
  }).filter((t) => t.chi);
}

const PAGINA_HDR = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };
const png = (b64) => new Response(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
const MANIFEST = JSON.stringify({ id: "/c/", name: "Turni PV", short_name: "Turni PV", description: "Calendario dei turni", start_url: "/c/", scope: "/c/",
  display: "standalone", background_color: "#f4f1ec", theme_color: "#1f6f5c", lang: "it",
  icons: [{ src: "/c/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/c/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" }] });

export default {
  // Ogni sera (alle 18 ora italiana) il promemoria a chi ha un turno che inizia domani, sulla pagina "solo calendario".
  async scheduled(event, env, ctx) {
    if (oraRoma() !== 18) return; // il cron gira alle 16 e alle 17 UTC: una delle due e le 18 in Italia (ora legale o solare)
    const domani = await turniDiDomani(env.DB);
    if (domani.length) ctx.waitUntil(svegliaWeb(env.DB, (d) => domani.some((t) => t.chi === d.persona)).catch((e) => console.log("Promemoria:", e && e.message)));
  },
  async fetch(req, env, ctx) {
    const res = await route(req, env);
    // Dopo ogni modifica riuscita, la novita parte subito verso i telefoni (senza far aspettare chi l'ha fatta).
    const pp = new URL(req.url).pathname;
    if (req.method === "POST" && res.status === 200 && !pp.endsWith("/api/admin") && !pp.startsWith("/api/web/") && ctx) {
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
        if (path === "/api/chat") {
          if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
          return json(200, await leggiChat(env.DB, url));
        }
        if (path.startsWith("/app/")) return await serveUpdate(path.slice(5), url);
        if (path === "/c") return new Response(null, { status: 301, headers: { Location: "/c/" } });
        if (path === "/c/") return new Response(PAGINA, { headers: PAGINA_HDR });
        if (path === "/c/sw.js") return new Response(SW, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/c/" } });
        if (path === "/c/manifest.webmanifest") return new Response(MANIFEST, { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=3600" } });
        if (path === "/c/icon-192.png") return png(ICON_192);
        if (path === "/c/icon-512.png") return png(ICON_512);
        if (path === "/api/web/chiave" || path === "/api/web/notifiche") {
          if (!(await authorized(req, env))) return json(401, { error: "Codice gruppo errato" });
          return json(200, path.endsWith("chiave") ? { chiave: await chiavePubblica(env.DB) } : await notificheWeb(env.DB, url));
        }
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
        if (path === "/api/web/iscrivi") return json(200, await iscrivi(env.DB, body, url.origin));
        if (path === "/api/web/disiscrivi") return json(200, await disiscrivi(env.DB, body));
        if (path === "/api/requests") return json(200, await createRequest(env.DB, body));
        if (path === "/api/chat") return json(200, await scriviChat(env.DB, body));
        if (path === "/api/admin") { await checkAdmin(env, body); return json(200, { ok: true }); }
        if (path === "/api/rotazione") { await checkAdmin(env, body); return json(200, await setRotazione(env.DB, body)); }
        if (path === "/api/restituzioni") return json(200, await chiediRestituzione(env.DB, body));
        const mr = path.match(/^\/api\/restituzioni\/([A-Za-z0-9_-]{1,64})\/(accetta|rifiuta|annulla)$/);
        if (mr) return json(200, await decidiRestituzione(env.DB, mr[1], mr[2], body));
        if (path === "/api/cambi/azzera") { await checkAdmin(env, body); return json(200, await azzeraCambi(env.DB)); }
        if (path === "/api/novita/azzera") {
          await checkAdmin(env, body);
          await env.DB.batch([env.DB.prepare("DELETE FROM eventi_per"), env.DB.prepare("DELETE FROM eventi"), env.DB.prepare(BUMP)]);
          return json(200, { ok: true });
        }
        if (path === "/api/riserve") { await checkAdmin(env, body); return json(200, await setRiserva(env.DB, body)); }
        if (path === "/api/periodi") { await checkAdmin(env, body); return json(200, await addPeriodo(env.DB, body)); }
        let mm = path.match(/^\/api\/periodi\/([A-Za-z0-9_-]{1,64})\/elimina$/);
        if (mm) { await checkAdmin(env, body); return json(200, await delPeriodo(env.DB, mm[1], body)); }
        mm = path.match(/^\/api\/turni\/(x?\d{4}-\d{2}-\d{2}(?:-\d{1,2})?)\/cambio$/);
        if (mm) { await checkAdmin(env, body); return json(200, await cambioGestore(env.DB, mm[1], body)); }
        mm = path.match(/^\/api\/turni\/(x\d{4}-\d{2}-\d{2}(?:-\d{1,2})?)\/(prendi|assegna)$/);
        if (mm && mm[2] === "prendi") return json(200, await prendiTurno(env.DB, mm[1], body));
        if (mm) { await checkAdmin(env, body); return json(200, await assegnaTurno(env.DB, mm[1], body)); }
        if (path === "/api/proposte") return json(200, await proponiTurno(env.DB, body));
        mm = path.match(/^\/api\/proposte\/([A-Za-z0-9_-]{1,64})\/(annulla|approva|rifiuta|togli)$/);
        if (mm && mm[2] === "annulla") return json(200, await annullaProposta(env.DB, mm[1], body));
        if (mm) { await checkAdmin(env, body); return json(200, await decidiProposta(env.DB, mm[1], mm[2], body)); }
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
