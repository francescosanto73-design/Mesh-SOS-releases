#!/usr/bin/env bash
# Crea, UNA VOLTA SOLA, la chiave con cui GitHub Actions firma l'APK di Turni PV.
# Tutti gli aggiornamenti devono essere firmati con la stessa chiave: conservala.
#
# Uso (sulla VM Oracle o su qualsiasi Linux/Mac con openssl):
#   curl -fsSL https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/main/turni-pv/server/crea_chiave.sh | bash
#
# Alla fine stampa i due valori da incollare nei Secrets del repository GitHub.
set -euo pipefail
umask 077
OUT="${1:-$HOME/turni-pv-chiave}"
if [ -e "$OUT/turnipv.p12" ]; then
  echo "Esiste gia $OUT/turnipv.p12: non la ricreo (perderesti gli aggiornamenti)."
else
  mkdir -p "$OUT"
  PW="$(openssl rand -hex 16)"
  openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 10000 \
    -subj "/CN=Turni PV" -keyout "$OUT/key.pem" -out "$OUT/cert.pem" 2>/dev/null
  openssl pkcs12 -export -name turnipv -inkey "$OUT/key.pem" -in "$OUT/cert.pem" \
    -out "$OUT/turnipv.p12" -passout "pass:$PW"
  rm -f "$OUT/key.pem"
  printf '%s\n' "$PW" > "$OUT/password.txt"
  base64 < "$OUT/turnipv.p12" | tr -d '\n' > "$OUT/turnipv.p12.base64.txt"
fi
cat <<EOF

Chiave salvata in: $OUT   (fanne una copia di sicurezza!)

Su GitHub: repository > Settings > Secrets and variables > Actions > New repository secret
  1) Nome: TURNI_KEYSTORE_B64        Valore: il contenuto di  $OUT/turnipv.p12.base64.txt
  2) Nome: TURNI_KEYSTORE_PASSWORD   Valore: il contenuto di  $OUT/password.txt

Per vederli:   cat $OUT/turnipv.p12.base64.txt ; echo ; cat $OUT/password.txt
EOF
