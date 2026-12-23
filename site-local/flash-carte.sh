#!/usr/bin/env bash
# Reprogramme The Things UNO (ATmega32u4, bootloader Caterina) depuis le Raspberry Pi.
#   bash flash-carte.sh holter_ttn.ino.hex
# Le .hex se compile sur le PC (Arduino IDE : Croquis > Exporter les binaires compilés,
# ou arduino-cli compile --fqbn arduino:avr:leonardo --output-dir ...).
# Aucun sudo requis : le service holter-backend libère le port pendant l'opération.
set -euo pipefail
DOSSIER="$(cd "$(dirname "$0")" && pwd)"
HEX="${1:?usage : bash flash-carte.sh fichier.hex}"
AVRDUDE="$DOSSIER/outils/avrdude/bin/avrdude"
CONF="$DOSSIER/outils/avrdude/etc/avrdude.conf"
[ -x "$AVRDUDE" ] || { echo "avrdude absent : $AVRDUDE"; exit 1; }

pid_service() { systemctl show -p MainPID --value holter-backend 2>/dev/null || echo 0; }
relancer_service() { p=$(pid_service); [ "$p" != "0" ] && kill "$p" 2>/dev/null || true; }

echo "== Le service libère le port série"
touch "$DOSSIER/PAUSE_SERIE"
trap 'rm -f "$DOSSIER/PAUSE_SERIE"; relancer_service; echo "== Service relancé"' EXIT
relancer_service
sleep 5

AVANT="$(ls /dev/ttyACM* 2>/dev/null || true)"
PORT="$(echo "$AVANT" | head -1)"
[ -n "$PORT" ] || { echo "!! aucune carte sur /dev/ttyACM*"; exit 1; }

echo "== Passage en mode bootloader ($PORT à 1200 bauds)"
# hupcl : la fermeture du port doit faire tomber DTR, c'est ce qui déclenche le redémarrage
# (le service règle le port en -hupcl, réglage qui reste attaché au port)
stty -F "$PORT" 1200 hupcl || true
# la carte redémarre : son port disparaît, puis le bootloader réapparaît (8 s pour agir)
PARTI=0
for i in $(seq 1 30); do [ -e "$PORT" ] || { PARTI=1; break; }; sleep 0.1; done
[ "$PARTI" = 1 ] || { echo "!! la carte n'a pas redémarré en bootloader (port toujours présent)"; exit 1; }
BOOT=""
for i in $(seq 1 60); do
  sleep 0.1
  BOOT="$(ls /dev/ttyACM* 2>/dev/null | head -1 || true)"
  [ -n "$BOOT" ] && break
done
[ -n "$BOOT" ] || { echo "!! le bootloader n'est pas apparu"; exit 1; }
sleep 0.5

echo "== Programmation via $BOOT"
timeout 60 "$AVRDUDE" -C "$CONF" -p atmega32u4 -c avr109 -P "$BOOT" -b 57600 -D -U "flash:w:$HEX:i"
echo "== Terminé"
