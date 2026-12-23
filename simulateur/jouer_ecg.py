#!/usr/bin/env python3
"""Fait jouer un enregistrement ECG (CSV de 3 600 valeurs) par le simulateur PicoECG-Sim, sans l'interface graphique.

    sg dialout -c "picoecg-sim/.venv/bin/python simulateur/jouer_ecg.py <fichier.csv> [/dev/ttyACM0]"

Protocole du simulateur (docs/protocole du dépôt) : 'L' puis ACK 'l', 7 200 octets (3 600 uint16 petit-boutiste)
et 1 octet de somme de contrôle, réponse '+' ; puis 'R' (ACK 'r') pour appliquer et démarrer.
"""
import struct
import sys
import time

import serial

fichier = sys.argv[1]
port = sys.argv[2] if len(sys.argv) > 2 else "/dev/ttyACM0"
valeurs = [int(float(l.split(",")[0])) for l in open(fichier) if l.strip()]
if len(valeurs) != 3600:
    sys.exit(f"{len(valeurs)} valeurs au lieu de 3600 : fichier refusé")
donnees = b"".join(struct.pack("<H", v) for v in valeurs)
somme = (256 - (sum(donnees) % 256)) & 0xFF

s = serial.Serial(port, 115200, timeout=3)
s.reset_input_buffer()
s.write(b"L")
if s.read(1) != b"l":
    sys.exit("pas d'ACK 'l' : le simulateur ne répond pas (programme du Pico arrêté ?)")
charge = donnees + bytes([somme])
for i in range(0, len(charge), 512):
    s.write(charge[i:i + 512])
    time.sleep(0.01)
rep = s.read(1)
if rep != b"+":
    sys.exit(f"transfert refusé (réponse {rep!r})")
s.write(b"R")
if s.read(1) != b"r":
    sys.exit("pas d'ACK 'r'")
print(f"en cours de lecture : {fichier.split('/')[-1]}")
s.close()
