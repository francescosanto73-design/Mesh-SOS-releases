#!/usr/bin/env bash
# Turni PV - chiave fissa per firmare l'APK, conservata nel database D1 privato su Cloudflare.
# La prima volta la crea, poi restituisce sempre la stessa: così i telefoni ricevono
# gli aggiornamenti senza dover disinstallare l'app.
#
# Uso (da GitHub Actions, con CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID nell'ambiente):
#   bash chiave_firma.sh <file-p12-da-scrivere> <file-password-da-scrivere>
# Non stampa mai la chiave né la password.
set -euo pipefail
umask 077
OUT_P12="$1"; OUT_PW="$2"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
cd "$WORK"

npm install --no-save --no-audit --no-fund --silent wrangler@4 >/dev/null 2>&1 || { echo "wrangler non installato"; exit 1; }
W="$WORK/node_modules/.bin/wrangler"

ID="$($W d1 list --json 2>/dev/null | python3 -c 'import json,sys
for d in json.load(sys.stdin):
    if d.get("name") == "turni-pv": print(d["uuid"]); break')" || true
[ -n "$ID" ] || { echo "Database turni-pv non trovato: pubblica prima il server su Cloudflare."; exit 1; }
cat > wrangler.toml <<EOF
name = "turni-pv-firma"
[[d1_databases]]
binding = "DB"
database_name = "turni-pv"
database_id = "$ID"
EOF

d1() { $W d1 execute turni-pv --remote --yes "$@" 2>/dev/null; }

d1 --command "CREATE TABLE IF NOT EXISTS firma(k TEXT PRIMARY KEY, v TEXT NOT NULL)" >/dev/null \
  || { echo "Tabella firma non creata."; exit 1; }

leggi() {  # scrive p12 e password se presenti entrambi; esce con 0 se ci sono
  d1 --command "SELECT k, v FROM firma" --json > rows.json || return 1
  python3 - rows.json "$OUT_P12" "$OUT_PW" <<'PY'
import base64, json, sys
rows = {r["k"]: r["v"] for r in json.load(open(sys.argv[1]))[0]["results"]}
if "p12" not in rows or "pw" not in rows:
    sys.exit(2)
open(sys.argv[2], "wb").write(base64.b64decode(rows["p12"]))
open(sys.argv[3], "w").write(rows["pw"])
PY
}

if ! leggi; then
  echo "Prima volta: creo la chiave di firma."
  PW="$(openssl rand -hex 16)"
  openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 10000 -subj "/CN=Turni PV" \
    -keyout key.pem -out cert.pem >/dev/null 2>&1
  openssl pkcs12 -export -name turnipv -inkey key.pem -in cert.pem -out new.p12 -passout "pass:$PW"
  B64="$(base64 < new.p12 | tr -d '\n')"
  # INSERT OR IGNORE: se due compilazioni partono insieme, resta la prima chiave salvata.
  printf "INSERT OR IGNORE INTO firma(k, v) VALUES('p12', '%s');\nINSERT OR IGNORE INTO firma(k, v) VALUES('pw', '%s');\n" \
    "$B64" "$PW" > ins.sql
  d1 --file ins.sql >/dev/null || { echo "Salvataggio della chiave non riuscito."; exit 1; }
  rm -f key.pem new.p12 ins.sql
  leggi || { echo "Chiave non leggibile dopo il salvataggio."; exit 1; }
fi

# Controllo: il file si apre con la password.
openssl pkcs12 -in "$OUT_P12" -passin "file:$OUT_PW" -nokeys -noout >/dev/null 2>&1 \
  || openssl pkcs12 -legacy -in "$OUT_P12" -passin "file:$OUT_PW" -nokeys -noout >/dev/null 2>&1 \
  || { echo "La chiave salvata non si apre con la sua password."; exit 1; }
echo "Chiave di firma pronta."
