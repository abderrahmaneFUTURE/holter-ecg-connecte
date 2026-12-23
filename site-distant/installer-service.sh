#!/usr/bin/env bash
# Installe le site distant comme service (démarrage automatique au branchement du Pi).
#   sudo bash installer-service.sh
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "à lancer avec sudo : sudo bash installer-service.sh"; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"
UTIL="${SUDO_USER:-$(stat -c %U "$DIR")}"
NODE="$(command -v node)"
bash "$DIR/distant.sh" stop 2>/dev/null || true
sed -e "s|__UTILISATEUR__|$UTIL|g" -e "s|__DOSSIER__|$DIR|g" -e "s|__NODE__|$NODE|g" "$DIR/holter-distant.service" > /etc/systemd/system/holter-distant.service
systemctl daemon-reload
systemctl enable --now holter-distant.service
sleep 2
systemctl --no-pager --lines=5 status holter-distant.service | cut -c1-140
