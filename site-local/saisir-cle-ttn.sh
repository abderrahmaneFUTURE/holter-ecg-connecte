#!/usr/bin/env bash
# Enregistre la clé API TTN (saisie masquée) dans ttn.env, puis relance le service.
#   bash saisir-cle-ttn.sh [application] [carte]
cd "$(dirname "$0")" || exit 1
APP="${1:-temp-hum-ceri-c133}"
CARTE="${2:-temp-hum-sensor-5}"
printf "Colle la clé API TTN (rien ne s'affiche), puis Entrée : "
read -rs CLE
echo
case "$CLE" in
  NNSXS.*) ;;
  *) echo "Cette clé ne ressemble pas à une clé TTN (elle doit commencer par NNSXS.). Rien n'est enregistré."; exit 1 ;;
esac
umask 077
cat > ttn.env <<FIN
TTN_APP_ID=$APP
TTN_API_KEY=$CLE
TTN_HOST=eu1.cloud.thethings.network
TTN_DEVICE_ID=$CARTE
ADMIN_TOKEN=
FIN
echo "Clé enregistrée dans ttn.env (lisible par toi seul). Relance du service..."
kill "$(systemctl show -p MainPID --value holter-backend)"
sleep 8
journalctl -u holter-backend -n 6 --no-pager | grep -i "\[ttn\]" | cut -c1-160
