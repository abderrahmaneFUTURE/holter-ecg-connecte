# Holter ECG : site local (Raspberry Pi)

Site **local**, en lecture seule, pour le patient et les soignants sur place. Pas de connexion, pas de réglage des seuils : le réglage à distance est dans `../site-distant` (service séparé, avec connexion et rôles).

```
PicoECG-Sim ─A0─► The Things UNO ─USB─► server.js ─► InfluxDB 1.8 (base holter, 7 jours)
                        │ LoRa                 ▲
                        ▼                      │ MQTT, lecture seule (RSSI, SNR)
                  passerelle ──► The Things Network
navigateur ◄── http://<pi>:3000 (ECG en direct, historique, liaison LoRa)
```

## Fichiers

| Fichier | Rôle |
|---|---|
| `server.js` | lit la carte (USB), écrit dans InfluxDB, s'abonne à TTN, sert l'API et le site. Aucune dépendance npm (Node ≥ 18). |
| `mqtt-lite.js` | client MQTT 3.1.1 minimal sur TLS |
| `public/` | page web, sans bibliothèque externe |
| `setup-pi.sh` | installation : InfluxDB 1.x, base `holter` (7 jours), groupe `dialout`, service `holter-backend` |
| `saisir-cle-ttn.sh` | saisie masquée de la clé d'API TTN, écrit `ttn.env` (600) et relance le service |
| `flash-carte.sh` | charge un `.hex` dans la carte depuis le Pi (avrdude fourni dans `outils/avrdude/`) |
| `ttn.env.exemple` | modèle de `ttn.env` (ne jamais versionner `ttn.env`) |
| `tests/test-local.js` | 30 vérifications en lecture seule contre le Pi |

## Lignes lues sur le port série

Un entier par échantillon (360/s), `HR,bpm,drapeaux` (0,75 s), `SEUILS,bas,haut`, `JOIN,0|1`, `DEVEUI,hex` (30 s), `TX,1|-1` (à chaque envoi LoRa). Les lignes `#…` sont ignorées. Le serveur sait aussi lire `LORA,rssi,snr`, que le programme actuel de la carte n'envoie pas.

## API (lecture seule)

| Route | Rôle |
|---|---|
| `GET /api/status` | état : port série, cadence, rejets, InfluxDB, carte, TTN |
| `GET /api/live` | flux SSE : `ecg` (paquets de 100 ms), `hr`, `carte`, `ttn` |
| `GET /api/ecg?start=&end=` | ECG : brut jusqu'à 5 000 points (≈ 14 s), sinon min/max par tranche |
| `GET /api/ecg.csv?start=&end=` | mesures brutes en CSV (1 h au plus) |
| `GET /api/hr`, `/api/ttn`, `/api/lora-carte` | FC de la carte, messages TTN (FC, seuils, RSSI, SNR, SF), qualité vue par la carte |

Dates en ISO 8601. Période limitée à 7 jours. Toute autre méthode que GET/HEAD renvoie 405.

## Installation

Depuis le PC (étapes complètes dans le `README.md` à la racine du dépôt) :

```bash
scp -r site-local <utilisateur>@berry.local:holter-ecg/pi-backend
ssh <utilisateur>@berry.local 'cd ~/holter-ecg/pi-backend && bash setup-pi.sh'
ssh -t <utilisateur>@berry.local "bash ~/holter-ecg/pi-backend/saisir-cle-ttn.sh <application> <objet>"
```

## Points d'attention

- **Horloge du Pi** : pas de pile ; sans serveur de temps joignable, la remettre à l'heure (`sudo date -s "…"`). La page affiche un bandeau si l'écart dépasse 1 minute.
- **Un seul lecteur du port série** : deux programmes sur le même port se partagent les octets.
- **TTN** : environ 30 s d'antenne et 10 messages descendants par jour. La carte envoie toutes les 5 min (30 s pendant 10 min après un démarrage) et tout de suite sur événement.
- Ne jamais faire émettre la carte sans son antenne.
