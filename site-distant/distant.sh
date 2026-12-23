#!/usr/bin/env bash
# Démarre / arrête / vérifie le site distant (sans droits administrateur).
#   bash distant.sh start | stop | restart | status | log
DIR="$(cd "$(dirname "$0")" && pwd)"
PID="$DIR/donnees/serveur.pid"
LOG="$DIR/donnees/serveur.log"
mkdir -p "$DIR/donnees"
chmod 700 "$DIR/donnees"

en_marche() { { [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; } || systemctl is-active --quiet holter-distant 2>/dev/null; }

case "${1:-status}" in
  start)
    if en_marche; then echo "déjà en marche (pid $(cat "$PID"))"; exit 0; fi
    (cd "$DIR"; setsid nohup node server.js >> "$LOG" 2>&1 < /dev/null & echo $! > "$PID")
    sleep 2
    if en_marche; then echo "site distant démarré (pid $(cat "$PID")), port ${PORT:-3001}"; else echo "échec au démarrage, voir : bash distant.sh log"; exit 1; fi ;;
  stop)
    if en_marche; then kill "$(cat "$PID")"; rm -f "$PID"; echo "arrêté"; else echo "pas en marche"; fi ;;
  restart) "$0" stop; sleep 1; "$0" start ;;
  status) if en_marche; then if [ -f "$PID" ]; then echo "en marche (pid $(cat "$PID"))"; else echo "en marche (service systemd holter-distant)"; fi; else echo "arrêté"; fi ;;
  log) tail -n 40 "$LOG" ;;
  *) echo "usage : bash distant.sh start|stop|restart|status|log"; exit 1 ;;
esac
