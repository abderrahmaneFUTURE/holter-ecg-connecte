# Holter ECG connecté

Prototype de **Holter connecté** : un ECG (simulé) est mesuré à 360 Hz par une carte The Things UNO, analysé sur la carte (fréquence cardiaque, bradycardie, tachycardie, rythme irrégulier, pause, signal perdu), enregistré en entier sur un Raspberry Pi, et résumé en **un message LoRa de 6 octets** envoyé à The Things Network (TTN). Deux sites web : un **site local** (patient, lecture seule) et un **site distant** (médecin, avec connexion, rôles *lecteur* et *médecin*, réglage des seuils à distance).

> Prototype pédagogique (M2 SYRIUS, UCE3 Application IOT, Université d'Avignon). Ce n'est pas un dispositif médical : aucun diagnostic.

**Auteurs** : Abderrahmane AIT EL MOUDDENE et Ahmed TANERHORT (binôme, M2 SYRIUS, Université d'Avignon).  
**Enseignants** : Marc Silanus et Eric Zouania.

```
PicoECG-Sim ──A0 + masse──> The Things UNO ──USB──> Raspberry Pi ──> site local (:3000, InfluxDB)
 (patient simulé)           (360 Hz, détection,         │
                             modem LoRa)                │ lecture seule du flux TTN (RSSI, SNR)
                                  │ LoRa 868 MHz        │
                              passerelle ──> TTN ──MQTT──> site distant (:3001, SQLite, connexion)
                                              ▲                   │ réglage des seuils (message descendant)
                                              └───────────────────┘
```

## Contenu

| Dossier | Rôle |
|---|---|
| `firmware/holter_ttu/` | programme de la carte (Arduino Leonardo) : acquisition, détection, modem RN2483 non bloquant |
| `site-local/` | site local Node.js + InfluxDB (lecture seule), scripts d'installation et de chargement du programme |
| `site-distant/` | site distant Node.js + SQLite : connexion, rôles, historique TTN, réglage des seuils |
| `ttn/` | décodeur et encodeur de messages (console TTN, *Payload formatters*) |
| `simulateur/` | `jouer_ecg.py` : change le rythme du simulateur sans interface graphique |

Aucune dépendance npm : Node.js 22 ou plus suffit (`node:sqlite` est intégré).

## Mise en œuvre

L'annexe A du dossier (PDF, remis à part avec le diaporama) détaille chaque étape avec captures ; les étapes ci-dessous en sont le résumé.

1. **PC** : `sudo apt install git python3-venv python3-tk arduino`, puis `sudo usermod -aG dialout $USER` et nouvelle session.
2. **Simulateur** : cloner `https://framagit.org/projets-2026/picoecg-sim`, `python3 -m venv .venv`, `pip install -r tools/requirements-gui.txt` ; les 1 000 CSV viennent du paquet `app-simulateur-ecg.deb` (`dpkg-deb -x` suffit). Lancer `app-gui-simulateur.py` sur un CSV `NSR`, ou `simulateur/jouer_ecg.py`.
3. **Câblage** : fil jaune du câble Grove (A0) sur `Vout_Sim`, fil noir (GND) sur la masse ; rouge et blanc isolés. Carte en USB sur le Pi, Pi en Ethernet sur le PC (connexion « partagée »).
4. **Raspberry Pi** : Raspberry Pi OS 32 bits, nom d'hôte `berry`, SSH par clé, heure juste ; puis `bash site-local/setup-pi.sh` (InfluxDB 1.8, base `holter` sur 7 jours, service `holter-backend`).
5. **TTN** : objet EU868, LoRaWAN 1.0.2, OTAA ; coller `ttn/payload-formatter.js` dans *Payload formatters* (montant et descendant).
6. **Carte** : `cp firmware/holter_ttu/secrets.example.h firmware/holter_ttu/secrets.h` (JoinEUI, AppKey), compiler pour *Arduino Leonardo*, charger depuis le Pi : `bash site-local/flash-carte.sh <fichier.hex>`.
7. **Clé d'API TTN** (lecture du trafic, plus écriture des messages descendants pour le site distant) : `bash site-local/saisir-cle-ttn.sh <application> <objet>` (saisie masquée).
8. **Site distant** : `cp ttn.env.exemple ttn.env`, `node outils/utilisateur.js ajouter <nom> medecin` (et `lecteur`), `bash distant.sh start` puis `sudo bash installer-service.sh`.
9. **Vérifier** : `http://<pi>:3000`, `http://<pi>:3001`, console TTN *Live data*, et :

```bash
node site-local/tests/test-local.js          # 30 vérifications (lecture seule sur le Pi)
node site-distant/tests/test-distant.js      # 65 vérifications (instance jetable, rien n'est envoyé à TTN)
```

`site-distant/tests/test-bout-en-bout.js` (16 vérifications) envoie deux vrais messages descendants : à lancer seulement si nécessaire (10 par jour au plus sur TTN).

## Secrets

Ne sont **jamais** dans le dépôt : `secrets.h` (clés LoRa), `*.hex` (le programme compilé contient ces clés), `ttn.env` (clé d'API TTN), `donnees/` (bases et comptes). Les mots de passe se tapent sans affichage et ne sont stockés que hachés (scrypt).

## Crédits

Simulateur PicoECG-Sim : dépôt de l'enseignement (`framagit.org/projets-2026/picoecg-sim`). Enregistrements ECG : base d'arythmies MIT-BIH (PhysioNet).
