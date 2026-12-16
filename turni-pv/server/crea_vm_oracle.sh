#!/usr/bin/env bash
# Turni PV - crea la VM "Sempre gratis" su Oracle, riprovando finché c'è posto.
# Da lanciare nella Cloud Shell della console Oracle (icona >_ in alto a destra):
#   bash <(curl -fsSL https://raw.githubusercontent.com/francescosanto73-design/Mesh-SOS-releases/main/turni-pv/server/crea_vm_oracle.sh) "ssh-ed25519 AAAA... commento"
# Alterna A1.Flex (1 OCPU, 6 GB, Ampere) e E2.1.Micro, un tentativo al minuto.
# Si ferma da solo appena una delle due viene creata. Ctrl+C per interrompere.
set -uo pipefail

SSH_KEY="${1:-}"
NAME="${TURNI_VM_NAME:-turnipv-free}"
PAUSA="${TURNI_VM_PAUSA:-60}"
case "$SSH_KEY" in ssh-*) ;; *) echo "Passa la chiave pubblica SSH tra virgolette come primo argomento."; exit 1;; esac
command -v oci >/dev/null || { echo "Manca il comando oci: lancia lo script nella Cloud Shell di Oracle."; exit 1; }

T="${OCI_TENANCY:-}"
[ -n "$T" ] || T="$(oci iam compartment list --include-root --query 'data[?"compartment-id"==null].id | [0]' --raw-output 2>/dev/null)"
[ -n "$T" ] || { echo "Non trovo il tenancy (compartimento radice)."; exit 1; }

AD="$(oci iam availability-domain list --compartment-id "$T" --query 'data[0].name' --raw-output)" || exit 1
SUBNET="$(oci network subnet list --compartment-id "$T" --all --query "data[?\"lifecycle-state\"=='AVAILABLE'].id | [0]" --raw-output)"
[ -n "$SUBNET" ] && [ "$SUBNET" != "null" ] || { echo "Nessuna subnet trovata nel compartimento radice."; exit 1; }

immagine() {  # $1 = forma: Ubuntu 24.04 più recente compatibile
  oci compute image list --compartment-id "$T" --operating-system "Canonical Ubuntu" --shape "$1" \
    --sort-by TIMECREATED --sort-order DESC --all \
    --query "data[?contains(\"operating-system-version\",'24.04')].id | [0]" --raw-output 2>/dev/null
}
IMG_A1="$(immagine VM.Standard.A1.Flex)"
IMG_E2="$(immagine VM.Standard.E2.1.Micro)"
echo "Dominio: $AD"
echo "Immagine A1: ${IMG_A1:-nessuna}"
echo "Immagine E2: ${IMG_E2:-nessuna}"
ok() { [ -n "$1" ] && [ "$1" != "null" ]; }
ok "$IMG_A1" || ok "$IMG_E2" || { echo "Nessuna immagine Ubuntu 24.04 trovata: mi fermo."; exit 1; }

ESISTE="$(oci compute instance list --compartment-id "$T" --display-name "$NAME" --all \
  --query "data[?\"lifecycle-state\"!='TERMINATED' && \"lifecycle-state\"!='TERMINATING'].id | [0]" --raw-output 2>/dev/null)"
if [ -n "$ESISTE" ] && [ "$ESISTE" != "null" ]; then echo "Esiste già un'istanza \"$NAME\": non ne creo un'altra."; exit 0; fi

META="$(python3 -c 'import json,sys;print(json.dumps({"ssh_authorized_keys":sys.argv[1]}))' "$SSH_KEY")"
prova() {  # $1 forma, $2 immagine, $3 config forma (facoltativa)
  [ -n "$2" ] && [ "$2" != "null" ] || return 2
  local extra=(); [ -n "${3:-}" ] && extra=(--shape-config "$3")
  oci compute instance launch --compartment-id "$T" --availability-domain "$AD" --display-name "$NAME" \
    --shape "$1" "${extra[@]}" --image-id "$2" --subnet-id "$SUBNET" --assign-public-ip true \
    --metadata "$META" --query 'data.id' --raw-output 2>"$ERR"
}

ERR="$(mktemp)"; N=0
while :; do
  N=$((N+1))
  for f in A1 E2; do
    if [ "$f" = A1 ]; then ID="$(prova VM.Standard.A1.Flex "$IMG_A1" '{"ocpus":1,"memoryInGBs":6}')"; RC=$?
    else ID="$(prova VM.Standard.E2.1.Micro "$IMG_E2")"; RC=$?; fi
    if [ $RC -eq 0 ] && [ -n "$ID" ]; then
      echo "$(date +%H:%M) Creata ($f)! Attendo l'avvio..."
      oci compute instance get --instance-id "$ID" --wait-for-state RUNNING --max-wait-seconds 600 >/dev/null 2>&1
      IP="$(oci compute instance list-vnics --instance-id "$ID" --query 'data[0]."public-ip"' --raw-output 2>/dev/null)"
      echo "FATTO. IP pubblico: $IP   (utente: ubuntu)"
      rm -f "$ERR"; exit 0
    fi
    [ $RC -eq 2 ] && continue
    if grep -qiE 'capacity|TooManyRequests|429|InternalError|500' "$ERR"; then
      echo "$(date +%H:%M) tentativo $N, $f: niente posto"
    else
      echo "Errore diverso dalla capacità, mi fermo:"; cat "$ERR"; rm -f "$ERR"; exit 1
    fi
  done
  sleep "$PAUSA"
done
