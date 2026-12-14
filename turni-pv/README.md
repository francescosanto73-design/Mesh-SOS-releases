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

## 1. Installare il servizio sulla VM Oracle

Collegati in SSH alla VM e lancia:

```bash
curl -fsSL https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/main/turni-pv/server/install.sh | sudo bash
```

Lo script crea l'utente `turnipv`, la cartella `/opt/turni-pv` e il servizio `turni-pv`, e apre la porta **8787**
nel firewall della VM. Alla fine stampa l'**indirizzo**, il **codice gruppo** e un **link di configurazione** da mandare ai colleghi.

Per caricare i turni attuali, prima della prima installazione copia `seed.json` in `/tmp/seed.json` sulla VM.

Poi, nella **console Oracle**: Networking > Virtual Cloud Networks > (la tua VCN) > Security Lists > Add Ingress Rule:
source `0.0.0.0/0`, protocollo TCP, porta di destinazione `8787`.

Comandi utili: `journalctl -u turni-pv -f` (log), `sudo systemctl restart turni-pv`,
`sudo cat /etc/turni-pv.env` (codice gruppo). I dati stanno in `/opt/turni-pv/data/turni.db`.

## 2. Chiave di firma (una volta sola)

Gli aggiornamenti si installano solo se ogni APK è firmato con la **stessa** chiave.

```bash
curl -fsSL https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/main/turni-pv/server/crea_chiave.sh | bash
```

Poi su GitHub: Settings > Secrets and variables > Actions > New repository secret:
- `TURNI_KEYSTORE_B64`: il contenuto di `~/turni-pv-chiave/turnipv.p12.base64.txt`
- `TURNI_KEYSTORE_PASSWORD`: il contenuto di `~/turni-pv-chiave/password.txt`

Conserva una copia della cartella `~/turni-pv-chiave`: se la perdi, gli utenti dovranno disinstallare e reinstallare l'app.

## 3. Pubblicare una versione

A ogni modifica in `turni-pv/` su `main` (oppure con Actions > Build Turni PV > Run workflow),
GitHub Actions compila l'APK firmato e lo mette sul branch `turni-pv-dist`. Entro 10 minuti la VM lo scarica.
Le app aperte mostrano "Nuova versione disponibile > Aggiorna", oppure arriva una notifica.
Senza i Secrets la build produce solo un APK di prova (debug), che non viene pubblicato.

## 4. Installare l'app sui telefoni

1. Dal telefono apri `http://IP-DELLA-VM:8787/app/turni-pv.apk` e installa (consenti "origini sconosciute").
2. Apri il link di configurazione `turnipv://config?...` stampato da `install.sh`, oppure inserisci a mano indirizzo e codice.
3. In alto scegli "Tu sei". Al primo aggiornamento Android chiede di consentire a Turni PV di installare app.

## Note

- Il collegamento è in `http` semplice: il codice gruppo e i turni passano in chiaro. Per usare HTTPS serve un dominio
  (si può aggiungere dopo, ad esempio con Caddy, cambiando solo l'indirizzo nell'app).
- "Tu sei" si basa sulla fiducia, come nella versione web: chiunque abbia il codice gruppo può agire a nome di un collega.
- Per cambiare i turni (confermare le proposte, aggiungere mesi) si modifica il database sulla VM. Lo schema è in `turni_server.py`.
