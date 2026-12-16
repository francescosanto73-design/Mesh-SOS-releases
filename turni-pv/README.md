# Turni PV

App Android per i turni di guardia notturna/festiva, con richieste di cambio condivise.
I dati e gli aggiornamenti dell'app passano dalla **VM Oracle** (la stessa di Mesh SOS),
tramite un piccolo servizio separato che non tocca Mesh SOS.

```
GitHub Actions ──build firmata──▶ branch turni-pv-dist ──ogni 10 min──▶ VM Oracle ──▶ telefoni
                                                                     (turni + cambi + APK)
```

- `app/`: l'app Android (WebView con l'interfaccia in `app/src/main/assets/index.html`).
- `server/turni_server.py`: il servizio per la VM. Usa solo Python 3, con un database SQLite.
- `server/install.sh`: installa o aggiorna il servizio sulla VM.
- `server/aggiorna_app.sh`: scarica sulla VM l'ultima versione dell'APK.
- `server/crea_chiave.sh`: crea, una volta sola, la chiave di firma dell'APK.

## 1. Installazione da GitHub (consigliata, nessun comando da lanciare)

Su GitHub: Settings > Secrets and variables > Actions > **New repository secret**. Aggiungi:

| Nome | Valore |
|---|---|
| `ORACLE_HOST` | IP pubblico della VM |
| `ORACLE_USER` | utente SSH (`ubuntu` su Ubuntu, `opc` su Oracle Linux) |
| `ORACLE_SSH_KEY` | tutto il contenuto del file della chiave privata SSH della VM (righe `-----BEGIN` ... `-----END` comprese) |
| `TURNI_CODE` | un codice gruppo scelto da te (6-64 caratteri: lettere, numeri, `.` `_` `-`) |
| `TURNI_SEED_JSON` | (facoltativo) turni iniziali diversi da quelli del repository, usati solo alla prima installazione |

Poi: **Actions > "Turni PV - installa su Oracle" > Run workflow**. Il workflow:
1. si collega alla VM in SSH e installa (o aggiorna) il servizio `turni-pv` sulla porta **8787**, senza toccare Mesh SOS;
2. crea sulla VM, una volta sola, la chiave di firma dell'app (`/opt/turni-pv/keys`, leggibile solo da root);
3. controlla se la porta 8787 si raggiunge da Internet;
4. avvia "Build Turni PV", che firma l'APK con quella chiave e lo copia sulla VM.

Da quel momento ogni modifica a `turni-pv/` su `main` produce una nuova versione, che arriva ai telefoni.

**Porta 8787:** nella console Oracle vai su Networking > Virtual Cloud Networks > (la tua VCN) > Security Lists > Add Ingress Rule:
source `0.0.0.0/0`, protocollo TCP, porta di destinazione `8787`.

Il repository è pubblico, ma i log non mostrano mai codice, IP o turni. I Secrets non sono visibili a nessuno, nemmeno a te dopo averli salvati.
Attenzione: chi ha accesso in scrittura al repository può usare la chiave SSH. Se vuoi, usa una chiave dedicata solo a questo.

Fai una copia di `/opt/turni-pv/keys` sulla VM: se la chiave si perde, gli utenti dovranno disinstallare e reinstallare l'app.

## 2. Installazione manuale (alternativa)

Collegato in SSH alla VM:

```bash
curl -fsSL https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/main/turni-pv/server/install.sh | sudo bash
```

Lo script stampa alla fine indirizzo, codice gruppo e link di configurazione. Alla prima installazione carica i turni di `server/seed.json` (o di `/tmp/seed.json`, se presente).
Comandi utili: `journalctl -u turni-pv -f` (log), `sudo systemctl restart turni-pv`, `sudo cat /etc/turni-pv.env`.
I dati stanno in `/opt/turni-pv/data/turni.db`.

## 2b. In alternativa: Cloudflare (gratis, senza VM)

Il server dei turni può girare anche su **Cloudflare Workers + D1** (cartella `cloudflare/`),
con la stessa API: nell'app basta mettere come server `https://turni-pv.<tuo-nome>.workers.dev`.

1. Crea un account gratuito su cloudflare.com e apri una volta **Workers e Pages**.
2. **Profilo → API Tokens → Create Token →** modello *Edit Cloudflare Workers*, aggiungi il permesso
   *Account · D1 · Edit*, crea il token.
3. Secrets del repository: `CLOUDFLARE_API_TOKEN` (il token), `CLOUDFLARE_ACCOUNT_ID`
   (l'Account ID, in Workers e Pages a destra), `TURNI_CODE` (il codice gruppo).
4. **Actions → "Turni PV - pubblica su Cloudflare" → Run workflow.** Crea il database, carica i turni
   iniziali (solo se vuoto) e pubblica il Worker. L'indirizzo è in Workers e Pages → turni-pv.

Gli aggiornamenti dell'app arrivano dal branch `turni-pv-dist`. La chiave di firma fissa si crea da sola
alla prima compilazione su main e resta nel database D1 privato (tabella `firma`, mai letta dal Worker);
in alternativa si possono usare i Secrets `TURNI_KEYSTORE_B64` e `TURNI_KEYSTORE_PASSWORD` (`server/crea_chiave.sh`).
Prima installazione sui telefoni: `https://turni-pv.<tuo-nome>.workers.dev/app/turni-pv.apk`.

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

Il server Cloudflare calcola i turni da solo, senza fine:
- un turno ogni **sabato-domenica**;
- per ogni festività nazionale che cade da lunedì a venerdì, un turno **vigilia + festivo** (es. 24-25 dic);
- i turni si assegnano **a rotazione** nell'ordine della sequenza (dal 19 dic 2026: Annabella, Silvana, Luigi,
  Graziella, Antonella).

Alle impostazioni dell'app si entra solo con il **codice impostazioni**, il Secret `TURNI_ADMIN_CODE`
(4-64 caratteri, diverso dal codice gruppo); senza quel Secret le impostazioni restano bloccate.
La sequenza si cambia dall'app (**Impostazioni → Sequenza dei turni**): vale dal turno scelto in poi, e quel turno
tocca al primo della lista. I turni passati restano quelli salvati. Ogni richiesta di cambio richiede un commento.
Il server Python per la VM (`server/`) non ha queste funzioni: è la versione precedente.

## 3. Versioni dell'app

- **Con i Secrets `ORACLE_*`** (sezione 1): la build su `main` firma con la chiave della VM e pubblica direttamente sulla VM.
- **In alternativa**, con `crea_chiave.sh` e i Secrets `TURNI_KEYSTORE_B64` / `TURNI_KEYSTORE_PASSWORD`, la build pubblica sul branch `turni-pv-dist`, e la VM lo scarica ogni 10 minuti.
- Senza nessuno dei due, la build produce solo un APK di prova (debug), che non viene pubblicato.

Per mostrare una nota agli utenti: Actions > Build Turni PV > Run workflow > campo "note".

## 4. Installare l'app sui telefoni

1. Dal telefono apri `http://IP-DELLA-VM:8787/app/turni-pv.apk` e installa (consenti "origini sconosciute").
2. Inserisci indirizzo (`IP-DELLA-VM:8787`) e codice gruppo. In alternativa apri un link di configurazione
   `turnipv://config?server=http%3A%2F%2FIP-DELLA-VM%3A8787&code=CODICE`, da mandare in famiglia su WhatsApp.
3. In alto scegli "Tu sei". Al primo aggiornamento Android chiede di consentire a Turni PV di installare app.

## Note

- Il collegamento è in `http` semplice: il codice gruppo e i turni passano in chiaro. Per usare HTTPS serve un dominio
  (si può aggiungere dopo, ad esempio con Caddy, cambiando solo l'indirizzo nell'app).
- "Tu sei" si basa sulla fiducia, come nella versione web: chiunque abbia il codice gruppo può agire a nome di un altro.
- Per cambiare i turni (confermare le proposte, aggiungere mesi) si modifica il database sulla VM. Lo schema è in `turni_server.py`.
