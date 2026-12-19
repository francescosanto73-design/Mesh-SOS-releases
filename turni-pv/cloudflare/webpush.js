// Notifiche della pagina "solo calendario" (Web Push standard, senza Firebase).
// La coppia di chiavi VAPID si genera da sola la prima volta e resta nel database privato (meta 'vapid'):
// non passa mai dai log ne dal repository. Le notifiche partono senza contenuto: il service worker della
// pagina, svegliato dalla notifica, chiede al server cosa c'e di nuovo (cosi non serve cifrare nulla).

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlText = (s) => b64url(new TextEncoder().encode(s));

let chiavi = null; // { pub, key } in memoria finche il Worker resta caldo

async function vapid(db) {
  if (chiavi) return chiavi;
  let v = await db.prepare("SELECT v FROM meta WHERE k = 'vapid'").first("v");
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const priv = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const pub = b64url(await crypto.subtle.exportKey("raw", kp.publicKey));
    // Se due richieste la creano insieme vince la prima: si rilegge quella salvata.
    await db.prepare("INSERT OR IGNORE INTO meta(k, v) VALUES('vapid', ?)").bind(JSON.stringify({ pub, priv })).run();
    v = await db.prepare("SELECT v FROM meta WHERE k = 'vapid'").first("v");
  }
  const { pub, priv } = JSON.parse(v);
  const key = await crypto.subtle.importKey("jwk", priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  chiavi = { pub, key };
  return chiavi;
}

/** Chiave pubblica da dare al browser per iscriversi. */
export async function chiavePubblica(db) {
  return (await vapid(db)).pub;
}

export async function iscrivi(db, body, origine) {
  const s = body && body.sub;
  const endpoint = String((s && s.endpoint) || "");
  if (!/^https:\/\/[^\s]{10,900}$/.test(endpoint)) throw Object.assign(new Error("Iscrizione non valida"), { status: 400 });
  const persona = String(body.persona ?? "").slice(0, 30);
  await db.batch([
    db.prepare(`INSERT INTO web_push(endpoint, persona, creato_il) VALUES(?1, ?2, ?3)
      ON CONFLICT(endpoint) DO UPDATE SET persona = ?2`).bind(endpoint, persona, Date.now()),
    db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES('web_origine', ?)").bind(origine),
  ]);
  return { ok: true };
}

export async function disiscrivi(db, body) {
  await db.prepare("DELETE FROM web_push WHERE endpoint = ?").bind(String(body.endpoint ?? "")).run();
  return { ok: true };
}

/** Manda una notifica (senza contenuto) a ogni iscrizione scelta; toglie quelle che il browser ha chiuso. */
export async function svegliaWeb(db, scegli) {
  const { results } = await db.prepare("SELECT endpoint, persona FROM web_push").all();
  const dest = results.filter(scegli);
  if (!dest.length) return 0;
  const { pub, key } = await vapid(db);
  const sub = (await db.prepare("SELECT v FROM meta WHERE k = 'web_origine'").first("v")) || "https://turni-pv.workers.dev";
  const now = Math.floor(Date.now() / 1000);
  const jwt = {};
  let inviati = 0;
  for (const d of dest) {
    const aud = new URL(d.endpoint).origin;
    if (!jwt[aud]) {
      const head = b64urlText(JSON.stringify({ typ: "JWT", alg: "ES256" }));
      const body = b64urlText(JSON.stringify({ aud, exp: now + 12 * 3600, sub }));
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${head}.${body}`));
      jwt[aud] = `${head}.${body}.${b64url(sig)}`;
    }
    try {
      const r = await fetch(d.endpoint, { method: "POST",
        headers: { TTL: "43200", Urgency: "high", Authorization: `vapid t=${jwt[aud]}, k=${pub}` } });
      if (r.status === 404 || r.status === 410) await db.prepare("DELETE FROM web_push WHERE endpoint = ?").bind(d.endpoint).run();
      else if (r.ok) inviati++;
      else console.log("Web push: HTTP", r.status);
    } catch (e) {
      console.log("Web push:", e && e.message);
    }
  }
  return inviati;
}
