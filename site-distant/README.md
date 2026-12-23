# Holter ECG : site distant

Suivi du patient par le médecin, à distance. Service **indépendant** du site local :

```
carte --LoRa--> passerelle --> TTN --MQTT--> site distant (SQLite, port 3001)
                                   <--MQTT-- (seuils : downlink)
médecin : navigateur --HTTP + connexion--> site distant
```

- Il ne voit ni la carte, ni le câble USB, ni l'ECG : seulement les messages LoRa (fréquence cardiaque, alertes, RSSI/SNR).
- Il peut tourner sur n'importe quelle machine avec Node 22 ou plus (aucune dépendance npm).
- Le site **local** (`site-local`, port 3000 du Pi) reste en lecture seule et ne règle rien.

## Droits

| | lecteur | médecin |
|---|---|---|
| fréquence cardiaque, alertes, historique, RSSI/SNR, export CSV | oui | oui |
| régler les seuils d'alerte (envoyés à la carte) | non | oui, avec confirmation |

Chaque réglage est enregistré avec son auteur et son état (en attente, appliquée, remplacée, non confirmée).
Limite : 10 réglages par 24 h (usage équitable de TTN pour les downlinks).

## Première mise en route (sur le Pi)

```bash
cd ~/holter-ecg/site-distant
cp ttn.env.exemple ttn.env        # puis y mettre la clé API TTN (ou voir plus bas)
node outils/utilisateur.js ajouter dr-martin medecin      # le mot de passe se tape, sans s'afficher
node outils/utilisateur.js ajouter infirmier1 lecteur
bash distant.sh start             # http://berry.local:3001
```

Démarrage automatique au branchement du Pi (une fois, avec les droits administrateur) :

```bash
sudo bash installer-service.sh
```

Autres commandes : `bash distant.sh stop | restart | status | log`, `node outils/utilisateur.js liste | mot-de-passe <nom> | supprimer <nom>`.
Les comptes sont dans `donnees/utilisateurs.json` (mots de passe hachés avec scrypt, jamais en clair).

Reprise de l'historique déjà vu par le site local (une seule fois) :
`node outils/importer-historique-local.js http://127.0.0.1:3000 3`

## Sécurité mise en place

- mots de passe : scrypt (sel aléatoire), minimum 10 caractères, saisie masquée ;
- session : jeton aléatoire de 256 bits dans un cookie `HttpOnly`, `SameSite=Strict`, fermée après 30 min d'inactivité ou 8 h ;
- essais de connexion limités : 5 échecs, puis blocage de 30 s qui double à chaque échec (15 min au plus) ; même message pour un compte inconnu et un mauvais mot de passe ;
- toute écriture exige un en-tête `X-Holter` et du JSON (protection contre les requêtes venant d'un autre site) et le rôle `medecin` ;
- tout est refusé sans connexion, y compris le code de l'application ; en-têtes `Content-Security-Policy`, `X-Frame-Options`, `nosniff` ;
- la clé TTN n'est jamais envoyée au navigateur ; `ttn.env` et `donnees/` sont en mode 600/700.

Sur Internet, mettre le site derrière HTTPS (par exemple un proxy inverse) et définir `COOKIE_SECURE=1` : en HTTP simple, mot de passe et cookie circulent en clair. Sur le réseau local, c'est acceptable pour la démonstration.

## Essais

```bash
node tests/test-distant.js            # 65 essais, mode simulation, rien n'est envoyé à TTN
NOM=... MDP=... node tests/test-bout-en-bout.js    # avec la vraie carte : envoie 2 réglages de seuils
SIMULATE=1 node server.js             # données fictives pour essayer l'interface (bandeau « simulation »)
```
