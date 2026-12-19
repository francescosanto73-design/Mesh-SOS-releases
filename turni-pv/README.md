# Turni PV

App Android per i turni di guardia notturna/festiva della famiglia, con richieste di cambio condivise.
Il server gira su **Cloudflare Workers + D1** (piano gratuito, cartella `cloudflare/`); le notifiche
istantanee passano da Firebase Cloud Messaging (facoltativo).

```
GitHub Actions ──build firmata──▶ branch turni-pv-dist ──▶ Worker Cloudflare (/app/…) ──▶ telefoni
                                                          (turni, cambi, novità in D1)
```

- `app/`: l'app Android (WebView con l'interfaccia in `app/src/main/assets/index.html`).
- `cloudflare/worker.js`, `calendario.js`, `push.js`: il server (API, calendario perpetuo, notifiche).
- `cloudflare/schema.sql`: lo schema del database D1; `seed.json` + `seed_to_sql.py`: i turni iniziali (storico).

## 1. Pubblicare il server (GitHub Actions, nessun comando da lanciare)

1. Crea un account gratuito su cloudflare.com e apri una volta **Workers e Pages**.
2. **Profilo → API Tokens → Create Token →** modello *Edit Cloudflare Workers*, aggiungi il permesso
   *Account · D1 · Edit*, crea il token.
3. Secrets del repository (Settings → Secrets and variables → Actions):

| Nome | Valore |
|---|---|
| `CLOUDFLARE_API_TOKEN` | il token del punto 2 |
| `CLOUDFLARE_ACCOUNT_ID` | l'Account ID (Workers e Pages, a destra) |
| `TURNI_CODE` | il codice gruppo (6-64 caratteri: lettere, numeri, `.` `_` `-`) |
| `TURNI_ADMIN_CODE` | il codice delle impostazioni (4-64 caratteri, diverso dal codice gruppo) |
| `FIREBASE_SERVICE_ACCOUNT`, `FIREBASE_GOOGLE_SERVICES` | facoltativi, per le notifiche istantanee (vedi sotto) |

4. **Actions → "Turni PV - pubblica su Cloudflare" → Run workflow.** Crea il database, carica i turni
   iniziali (solo se vuoto) e pubblica il Worker. Parte da solo a ogni modifica di `turni-pv/cloudflare/` su `main`.

Il repository è pubblico, ma i log non mostrano mai codici, indirizzo o turni.

## 2. Versioni dell'app

Ogni modifica a `turni-pv/` su `main` avvia "Build Turni PV": firma l'APK con la chiave fissa e lo pubblica sul
branch `turni-pv-dist`; il Worker lo distribuisce e i telefoni vedono "Nuova versione disponibile".
La chiave di firma si crea da sola alla prima compilazione e resta nel database D1 privato (tabella `firma`,
mai letta dal Worker); in alternativa si possono usare i Secrets `TURNI_KEYSTORE_B64` e `TURNI_KEYSTORE_PASSWORD`
(un file PKCS12 con alias `turnipv`). Senza chiave la build produce solo un APK di prova (debug), non pubblicato.
Non usa le Release del repository (riservate a Mesh SOS).

Per mostrare una nota agli utenti: Actions → Build Turni PV → Run workflow → campo "note".

## 3. Installare l'app sui telefoni

Dalle impostazioni dell'app (Collegamento al server) l'amministratore condivide il **link di invito**
(`https://<server>/invito#<codice>`): chi lo apre scarica l'app e la collega con un tocco. Il codice sta dopo `#`,
quindi non arriva al server. In alternativa: scarica `https://<server>/app/turni-pv.apk`: l'indirizzo del server è già
nell'app (lo inserisce la build, dall'account Cloudflare), quindi alla prima apertura basta scrivere il codice gruppo,
che resta salvato. In alto si sceglie "Tu sei".

"Tu sei" si basa sulla fiducia: chiunque abbia il codice gruppo può agire a nome di un altro.

Chi gestisce il calendario senza fare turni sceglie in "Tu sei" il profilo **Amministratore**: serve il codice delle
impostazioni, che su quel telefono resta salvato (impostazioni e approvazioni non lo chiedono più). L'amministratore non
prende, cede o propone turni, vede il saldo dei cambi di tutti, e il nome "Amministratore" non può entrare nella sequenza.

**Crediti e debiti sui turni.** Su ogni riquadro del calendario, da oggi al 31/12, compaiono i crediti e i debiti di chi
fa quel turno (es. "Debito: 1 turno con Graziella"). Accanto a un proprio credito c'è **Richiedi**: chiede a chi deve il
turno di prendere quel turno. La richiesta arriva come notifica solo a quella persona (avviso personale), che accetta o
rifiuta dal riquadro o dal tab Cambi; se accetta il turno passa a lei, il debito scende di uno e tutti ricevono la notifica.
Crediti e debiti si azzerano ogni 1° gennaio (contano i cambi accettati dall'inizio dell'anno, ora italiana).

**Chat di gruppo.** Scheda "Chat": messaggi a tutti (massimo 1000 caratteri), conservati per sempre nel database D1
(tabella `chat`). Ogni messaggio arriva come notifica a tutti gli altri (canale Android "Chat"); con la chat aperta i
messaggi nuovi compaiono ogni pochi secondi, e il numero sulla scheda conta quelli non letti.
Le richieste di cambio e i cambi accettati (anche le restituzioni) scrivono in chat un messaggio automatico
(tabella `chat_auto`, mostrato centrato e tratteggiato), con la sua notifica, oltre alla notifica del cambio.

**Pagina "solo calendario" (senza app).** `https://<server>/c/#<codice gruppo>`: per chi non installa l'APK
(anche iPhone). Mostra il calendario aggiornato con filtro per persona; dalle impostazioni dell'app
(Collegamento al server) l'amministratore condivide il link. Con "Aggiungi a schermata Home" diventa un'icona
con notifiche web: le novità per tutti (non a chi le ha fatte) e, ogni sera alle 18, il promemoria a chi ha un
turno che inizia il giorno dopo (cron del Worker alle 16 e 17 UTC). Notifiche Web Push standard: le chiavi VAPID
si generano da sole e restano nel database (meta `vapid`); le iscrizioni stanno in `web_push`. Le notifiche
partono senza contenuto e il service worker chiede al server cosa mostrare (`/api/web/notifiche`).

**Persone di riserva.** Nelle impostazioni (sezione "Persone di riserva") l'amministratore aggiunge chi non è nella
sequenza ma all'occorrenza copre un turno: può sceglierla come profilo, prendere turni liberi e accettare cambi, e chi
gestisce i turni può passarle un turno. Nel riepilogo compare solo negli anni in cui ha turni.
Non entra nel saldo dei cambi: non matura crediti, e chi viene sostituito non ha debiti verso di lei; il turno conta
nel riepilogo per lei e non più per chi è stato sostituito.

**Gestione dei turni dal calendario.** Chi ha il codice delle impostazioni (il profilo Amministratore, oppure una persona
che lo inserisce e sceglie "ricorda su questo telefono", es. chi gestisce il calendario per tutti) vede su ogni turno
"Cambia chi lo fa" (registra un cambio già deciso: conta nel saldo e chiude un'eventuale richiesta aperta) e, sui turni
infrasettimanali liberi, "Assegna a…". Vale anche per i turni degli ultimi 60 giorni. Il codice si toglie dal telefono
con "Dimentica il codice su questo telefono" (impostazioni, Collegamento).

## Turni infrasettimanali, saldo dei cambi, novità (server Cloudflare)

- **Turni infrasettimanali**: nelle impostazioni (protette dal codice) si aggiunge un periodo, un giorno della settimana
  (es. mercoledì-giovedì) e chi li copre: a rotazione tra persone scelte, oppure *liberi*. I turni liberi compaiono nel
  calendario con "Mi prendo questo turno" (vince il primo). L'amministratore può assegnare o liberare ogni turno, ed eliminare
  il periodo (si tolgono solo i turni da oggi in poi). I giorni già coperti da un turno del weekend o festivo si saltano.
- **Turni proposti**: dal calendario ("Aggiungi un turno fatto da te") chiunque propone una notte scoperta
  (es. si ferma un giorno in più), anche fino a 60 giorni fa; il turno entra nel calendario a suo nome solo dopo
  l'approvazione dell'amministratore (Impostazioni → Turni da approvare), che può anche toglierlo.
- **Saldo dei cambi** (tab Cambi): ogni cambio accettato fa sì che chi cede debba un turno a chi lo prende; i cambi
  in senso opposto tra le stesse due persone si compensano. Contano i cambi fatti con l'app.
- **Novità**: ogni cambiamento (richieste, cambi accettati, turni infrasettimanali, sequenza) finisce in un registro sul
  server; l'app lo mostra nel tab Cambi e avvisa con una notifica tutti gli altri (controllo in background ogni ~15 minuti).

## Notifiche istantanee (Firebase Cloud Messaging, facoltativo)

Senza Firebase i telefoni controllano il server ogni ~15 minuti. Con Firebase ogni novità arriva subito:
il Worker la manda all'argomento del gruppo (`turni_` + impronta del codice gruppo) e l'app, iscritta a quell'argomento,
mostra la notifica (non a chi ha fatto la modifica). Servono due Secret del repository:

- `FIREBASE_GOOGLE_SERVICES`: tutto il contenuto di `google-services.json` dell'app Android `it.turnipv.app`
  (usato dalla build dell'app);
- `FIREBASE_SERVICE_ACCOUNT`: tutto il contenuto del file JSON della chiave privata dell'account di servizio
  (Impostazioni progetto → Account di servizio → Genera nuova chiave privata; usato dal Worker per inviare).

Dopo averli salvati, rilancia i workflow "Turni PV - pubblica su Cloudflare" e "Build Turni PV".

## Calendario perpetuo (server Cloudflare)

Il server Cloudflare calcola i turni da solo, senza fine. Orari: weekend dalle 12:00 del sabato alle 20:00
della domenica; festivi e infrasettimanali dalle 20:00 del giorno prima alle 20:00 del giorno festivo o di ferie:
- un turno ogni **sabato-domenica**;
- per ogni festività nazionale che cade da lunedì a venerdì, un turno **vigilia + festivo** (es. 24-25 dic);
- se il festivo cade di **venerdì**, il titolare del weekend prende servizio alle 20:00 del festivo: il suo turno va da venerdì alle 20:00 a domenica alle 20:00 (due notti; es. Natale 2026: 24-25 vigilia + festivo, 25-27 weekend);
- i turni si assegnano **a rotazione** nell'ordine della sequenza (dal 19 dic 2026: Annabella, Silvana, Luigi,
  Graziella, Antonella).

Alle impostazioni dell'app si entra solo con il **codice impostazioni**, il Secret `TURNI_ADMIN_CODE`
(4-64 caratteri, diverso dal codice gruppo); senza quel Secret le impostazioni restano bloccate.
La sequenza si cambia dall'app (**Impostazioni → Sequenza dei turni**): vale dal turno scelto in poi, e quel turno
tocca al primo della lista. I turni passati restano quelli salvati. Ogni richiesta di cambio richiede un commento.
