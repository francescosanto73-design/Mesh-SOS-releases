#!/usr/bin/env bash
# Scarica l'ultima versione pubblicata dell'app Turni PV (branch "turni-pv-dist"
# del repository GitHub, che GitHub Actions aggiorna a ogni build) e la mette
# nella cartella da cui l'app prende gli aggiornamenti.
# Lo lancia il timer systemd turni-pv-aggiorna ogni 10 minuti.
set -euo pipefail

REPO="${TURNI_REPO:-francescosanto73-design/Mesh-SOS-releases}"
DEST="${TURNI_UPDATES_DIR:-/opt/turni-pv/updates}"
RAW="https://raw.githubusercontent.com/${REPO}/turni-pv-dist"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

curl -fsS --max-time 30 "$RAW/version.json?t=$(date +%s)" -o "$TMP/version.json" || { echo "Nessuna versione pubblicata (ancora)."; exit 0; }

read -r NEW_CODE APK SHA < <(python3 - "$TMP/version.json" <<'EOF'
import json, re, sys
v = json.load(open(sys.argv[1]))
apk = v["apk"]
assert re.fullmatch(r"[A-Za-z0-9._-]+\.apk", apk), "nome apk non valido"
assert re.fullmatch(r"[0-9a-f]{64}", v["sha256"]), "sha256 non valido"
print(int(v["versionCode"]), apk, v["sha256"])
EOF
)

CUR_CODE=0
if [ -f "$DEST/version.json" ]; then
  CUR_CODE="$(python3 -c 'import json,sys;print(int(json.load(open(sys.argv[1]))["versionCode"]))' "$DEST/version.json" 2>/dev/null || echo 0)"
fi
if [ "$NEW_CODE" -le "$CUR_CODE" ]; then echo "Gia aggiornato (versione $CUR_CODE)."; exit 0; fi

echo "Scarico la versione $NEW_CODE ($APK)"
curl -fsS --max-time 300 "$RAW/$APK" -o "$TMP/$APK"
echo "$SHA  $TMP/$APK" | sha256sum -c --quiet - || { echo "Hash dell'APK non corrisponde: annullo."; exit 1; }

install -m 644 "$TMP/$APK" "$DEST/$APK"
install -m 644 "$TMP/$APK" "$DEST/turni-pv.apk.new" && mv -f "$DEST/turni-pv.apk.new" "$DEST/turni-pv.apk"
# version.json per ultimo: l'app vede la nuova versione solo quando l'APK e gia al suo posto.
install -m 644 "$TMP/version.json" "$DEST/version.json.new" && mv -f "$DEST/version.json.new" "$DEST/version.json"
# Tiene solo le ultime 3 versioni numerate.
ls -1t "$DEST"/turni-pv-*.apk 2>/dev/null | tail -n +4 | xargs -r rm -f
echo "Pubblicata la versione $NEW_CODE."
