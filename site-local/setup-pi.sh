#!/usr/bin/env bash
# Installation du backend Holter ECG sur le Raspberry Pi (Raspberry Pi OS / Debian).
# A lancer sur le Pi, depuis le dossier pi-backend :   bash setup-pi.sh
#
# - InfluxDB 1.x depuis les dépôts Debian (fonctionne en 32 bits ; InfluxDB 2 exige du 64 bits)
# - Node.js depuis les dépôts Debian (il faut >= 18 pour fetch)
# - base "holter" conservée 7 jours (l'ECG brut fait ~31 millions de points par jour)
# - service systemd "holter-backend" démarré au boot
set -euo pipefail

DOSSIER="$(cd "$(dirname "$0")" && pwd)"
UTILISATEUR="$(id -un)"

echo "== Système"
. /etc/os-release
echo "$PRETTY_NAME, $(uname -m), $(free -m | awk '/Mem:/{print $2}') Mo de RAM"

echo "== InfluxDB 1.x"
# Le réseau de l'université (portail captif) bloque apt : on installe de préférence
# le paquet officiel copié depuis le PC (influxdb_1.8.10_armhf.deb dans ce dossier).
DEB="$(ls "$DOSSIER"/influxdb_*_armhf.deb 2>/dev/null | head -1 || true)"
if command -v influxd > /dev/null; then
  echo "déjà installé : $(influxd version 2>/dev/null | head -1)"
elif [ -n "$DEB" ]; then
  sudo dpkg -i "$DEB"
else
  sudo apt-get update
  sudo apt-get install -y influxdb influxdb-client
fi
if ! command -v node > /dev/null; then
  echo "!! Node.js absent : l'installer (>= 18) puis relancer."
  exit 1
fi

NODE_MAJ="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJ" -lt 18 ]; then
  echo "!! Node.js $(node -v) trop ancien (>= 18 requis). Mettre à jour Raspberry Pi OS (bookworm) ou installer Node 18+."
  exit 1
fi
echo "Node.js $(node -v)"

echo "== Démarrage d'InfluxDB"
sudo systemctl enable --now influxdb
for i in $(seq 1 30); do
  curl -sf -o /dev/null http://127.0.0.1:8086/ping && break
  sleep 1
done
curl -sf -o /dev/null http://127.0.0.1:8086/ping || { echo "!! InfluxDB ne répond pas sur :8086"; exit 1; }

echo "== Base holter (rétention 7 jours)"
influx -execute 'CREATE DATABASE holter WITH DURATION 7d'
influx -execute 'SHOW RETENTION POLICIES ON holter'

echo "== Accès au port série (groupe dialout)"
sudo usermod -aG dialout "$UTILISATEUR"

echo "== Service systemd holter-backend"
sed -e "s#__DOSSIER__#$DOSSIER#g" -e "s#__UTILISATEUR__#$UTILISATEUR#g" -e "s#__NODE__#$(command -v node)#g" \
  "$DOSSIER/holter-backend.service" | sudo tee /etc/systemd/system/holter-backend.service > /dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now holter-backend
sleep 2
systemctl --no-pager --lines=5 status holter-backend || true

IP="$(hostname -I | awk '{print $1}')"
echo
echo "Terminé. API : http://$IP:3000/api/status"
echo "Journaux    : journalctl -u holter-backend -f"
