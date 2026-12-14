#!/usr/bin/env bash
# Installa (o aggiorna) il servizio Turni PV sulla macchina virtuale Oracle.
# Uso, sulla VM:
#   curl -fsSL https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/main/turni-pv/server/install.sh | sudo bash
#
# Non tocca Mesh SOS: crea un utente, una cartella (/opt/turni-pv), un servizio
# systemd e apre una sola porta (default 8787). Si puo rilanciare: non cancella i dati.
set -euo pipefail

REPO="${TURNI_REPO:-francescosanto73-design/Mesh-SOS-releases}"
BRANCH="${TURNI_BRANCH:-main}"
PORT="${TURNI_PORT:-8787}"
BASE="https://raw.githubusercontent.com/${REPO}/${BRANCH}/turni-pv/server"
DIR=/opt/turni-pv
ENV_FILE=/etc/turni-pv.env

if [ "$(id -u)" -ne 0 ]; then echo "Lancia lo script con sudo."; exit 1; fi
command -v python3 >/dev/null || { echo "Serve python3: installalo (apt install python3 / dnf install python3)."; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3,8) else 1)' || { echo "Serve Python 3.8 o successivo."; exit 1; }
command -v curl >/dev/null || { echo "Serve curl."; exit 1; }

echo "==> Utente e cartelle"
id turnipv >/dev/null 2>&1 || useradd --system --home-dir "$DIR" --shell /usr/sbin/nologin turnipv
mkdir -p "$DIR/server" "$DIR/data" "$DIR/updates"

echo "==> Scarico i file del servizio ($BRANCH)"
curl -fsSL "$BASE/turni_server.py" -o "$DIR/server/turni_server.py"
curl -fsSL "$BASE/aggiorna_app.sh" -o "$DIR/server/aggiorna_app.sh"
chmod 755 "$DIR/server/aggiorna_app.sh"
# Dati iniziali: se accanto allo script (o in /tmp) c'e un seed.json lo usa al primo avvio.
for s in ./seed.json /tmp/seed.json; do
  if [ -f "$s" ] && [ ! -f "$DIR/data/turni.db" ]; then cp "$s" "$DIR/data/seed.json"; echo "    dati iniziali: $s"; fi
done
chown -R turnipv:turnipv "$DIR"

echo "==> Configurazione ($ENV_FILE)"
if [ ! -f "$ENV_FILE" ]; then
  CODE="$(python3 -c 'import secrets;print(secrets.token_urlsafe(9))')"
  cat > "$ENV_FILE" <<EOF
# Codice gruppo: lo inseriscono i colleghi nell'app (o arriva col link di configurazione).
TURNI_CODE=$CODE
TURNI_PORT=$PORT
TURNI_DATA_DIR=$DIR/data
TURNI_UPDATES_DIR=$DIR/updates
TURNI_REPO=$REPO
EOF
  chmod 640 "$ENV_FILE"; chown root:turnipv "$ENV_FILE"
fi
# shellcheck disable=SC1090
. "$ENV_FILE"
PORT="$TURNI_PORT"

echo "==> Servizio systemd"
cat > /etc/systemd/system/turni-pv.service <<EOF
[Unit]
Description=Turni PV (servizio app turni)
After=network-online.target
Wants=network-online.target

[Service]
User=turnipv
Group=turnipv
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/env python3 $DIR/server/turni_server.py
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DIR/data $DIR/updates
MemoryMax=200M

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/turni-pv-aggiorna.service <<EOF
[Unit]
Description=Turni PV - scarica l'ultima versione dell'app

[Service]
Type=oneshot
User=turnipv
EnvironmentFile=$ENV_FILE
ExecStart=$DIR/server/aggiorna_app.sh
EOF

cat > /etc/systemd/system/turni-pv-aggiorna.timer <<EOF
[Unit]
Description=Turni PV - controlla nuove versioni ogni 10 minuti

[Timer]
OnBootSec=2min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now turni-pv.service
systemctl restart turni-pv.service
systemctl enable --now turni-pv-aggiorna.timer

echo "==> Firewall della VM (porta $PORT)"
if command -v firewall-cmd >/dev/null && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-port="$PORT/tcp" >/dev/null && firewall-cmd --reload >/dev/null
  echo "    firewalld: porta $PORT aperta"
elif command -v iptables >/dev/null; then
  if ! iptables -C INPUT -p tcp --dport "$PORT" -m conntrack --ctstate NEW -j ACCEPT 2>/dev/null; then
    iptables -I INPUT -p tcp --dport "$PORT" -m conntrack --ctstate NEW -j ACCEPT
  fi
  if command -v netfilter-persistent >/dev/null; then netfilter-persistent save >/dev/null 2>&1 || true; fi
  echo "    iptables: porta $PORT aperta"
fi

sleep 1
if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null; then echo "==> Servizio attivo"; else
  echo "!! Il servizio non risponde: guarda  journalctl -u turni-pv -n 50"; exit 1; fi

# Prima copia dell'app, se gia pubblicata
systemctl start turni-pv-aggiorna.service || true

IP="$(curl -fsS --max-time 5 https://ifconfig.me 2>/dev/null || echo IP_PUBBLICO)"
URL="http://$IP:$PORT"
LINK="turnipv://config?server=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "$URL")&code=$TURNI_CODE"
cat <<EOF

=====================================================================
 Turni PV installato.
   Indirizzo server : $URL
   Codice gruppo    : $TURNI_CODE
   Scarica l'app    : $URL/app/turni-pv.apk   (dopo la prima pubblicazione)
   Link per i colleghi (configura l'app con un tocco):
     $LINK

 Ricorda: nella console Oracle apri la porta $PORT
 (Networking > Virtual Cloud Network > Security List > Ingress Rule TCP $PORT).
 Log:  journalctl -u turni-pv -f
=====================================================================
EOF
