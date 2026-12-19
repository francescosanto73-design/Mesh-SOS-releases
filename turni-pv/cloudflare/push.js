// Notifiche istantanee: ogni novita del registro "eventi" va, via Firebase Cloud Messaging,
// a tutti i telefoni iscritti all'argomento del gruppo. Senza il secret FCM_SERVICE_ACCOUNT non si manda
// nulla (i telefoni restano col controllo ogni ~15 minuti), ma il segno di "gia inviato" avanza lo stesso,
// cosi quando lo si configura non partono notifiche vecchie.

import { svegliaWeb } from "./webpush.js";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const RECENTI_MS = 15 * 60 * 1000;
let cache = null; // { email, token, exp }

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (s) => b64url(new TextEncoder().encode(s));

/** Stesso calcolo dell'app (Push.topicFor): "turni_" + primi 20 caratteri esadecimali dello SHA-256 del codice gruppo. */
export async function topicFor(code) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(code).trim()));
  return "turni_" + [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
}

async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cache && cache.email === sa.client_email && cache.exp > now + 60) return cache.token;
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const head = b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64urlText(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud: sa.token_uri || "https://oauth2.googleapis.com/token",
    iat: now, exp: now + 3600 }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  const r = await fetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${head}.${body}.${b64url(sig)}`,
  });
  if (!r.ok) throw new Error(`token Google: HTTP ${r.status}`);
  const j = await r.json();
  cache = { email: sa.client_email, token: j.access_token, exp: now + (j.expires_in || 3600) };
  return cache.token;
}

/** Manda le novita non ancora inviate. Chi arriva per secondo (richieste contemporanee) non rimanda le stesse. */
/** Prende in carico gli elementi nuovi di una tabella (eventi o chat) segnando il punto in meta[chiave]. */
async function nuovi(db, chiave, sql, initSql) {
  const last = await db.prepare("SELECT v FROM meta WHERE k = ?").bind(chiave).first("v");
  if (last == null) { await db.prepare(initSql).run(); return []; }
  const { results } = await db.prepare(sql).bind(Number(last)).all();
  if (!results.length) return [];
  const max = results[results.length - 1].id;
  const presa = await db.prepare("UPDATE meta SET v = ? WHERE k = ? AND v = ?").bind(String(max), chiave, String(last)).run();
  return presa.meta.changes ? results : [];
}

export async function inviaPush(env) {
  const db = env.DB;
  const eventi = await nuovi(db, "push_last", `SELECT e.*, p.per FROM eventi e LEFT JOIN eventi_per p ON p.evento_id = e.id
    WHERE e.id > ? ORDER BY e.id LIMIT 20`,
    "INSERT OR IGNORE INTO meta(k, v) SELECT 'push_last', CAST(COALESCE(MAX(id), 0) AS TEXT) FROM eventi");
  const chat = await nuovi(db, "chat_push_last", "SELECT * FROM chat WHERE id > ? ORDER BY id LIMIT 20",
    "INSERT OR IGNORE INTO meta(k, v) SELECT 'chat_push_last', CAST(COALESCE(MAX(id), 0) AS TEXT) FROM chat");
  // Pagina "solo calendario": le novita per tutti (non gli avvisi personali, da gestire nell'app), non a chi le ha fatte.
  const perTutti = eventi.filter((e) => !e.per && Date.now() - e.ts < RECENTI_MS);
  if (perTutti.length) await svegliaWeb(db, (d) => perTutti.some((e) => e.autore !== d.persona)).catch((e) => console.log("Web push:", e && e.message));
  if ((!eventi.length && !chat.length) || !env.FCM_SERVICE_ACCOUNT) return { inviati: 0 };

  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT);
  const token = await accessToken(sa);
  const topic = await topicFor(env.TURNI_CODE);
  const recente = (x) => Date.now() - x.ts < RECENTI_MS;
  // Testo vuoto per avvisi personali e chat: le app vecchie li ignorano.
  const dati = [
    ...eventi.filter(recente).map((e) => (e.per
      ? { id: String(e.id), autore: e.autore || "", testo: "", per: e.per, testo_per: e.testo, topic }
      : { id: String(e.id), autore: e.autore || "", testo: e.testo, topic })),
    ...chat.filter(recente).map((m) => ({ tipo: "chat", id: String(m.id), autore: m.autore, testo: "", chat: m.testo.slice(0, 900), topic })),
  ];
  let inviati = 0;
  for (const data of dati) {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { topic, data, android: { priority: "HIGH", ttl: "86400s" } } }),
    });
    if (r.ok) inviati++; else console.log("FCM: HTTP", r.status, (await r.text()).slice(0, 200));
  }
  return { inviati };
}
