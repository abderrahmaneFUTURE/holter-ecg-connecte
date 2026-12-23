// Holter connecté : programme de The Things UNO (ATmega32u4 + modem LoRa RN2483).
//
// Ce que fait la carte, en continu et sans jamais s'arrêter de mesurer :
//   1. mesure l'ECG sur A0 à 360 Hz ;
//   2. envoie chaque mesure au Raspberry Pi par le câble USB (une valeur par ligne) ;
//   3. détecte les battements (pics R) et calcule pouls, intervalles R-R et régularité ;
//   4. envoie par LoRa un résumé (6 octets avec PROTOCOLE_PI 1, le réglage actuel) toutes les
//      5 minutes, et tout de suite quand le rythme change (bradycardie, tachycardie, irrégulier,
//      pause, signal perdu) ;
//   5. reçoit par LoRa les seuils d'alerte réglés à distance (2 octets, port 1 avec PROTOCOLE_PI 1).
//
// Le modem LoRa est piloté directement (sans la bibliothèque TheThingsNetwork, qui bloquerait
// la carte environ 6 s à chaque envoi) : l'ECG continue d'être mesuré pendant les envois.
//
// Clés : copier secrets.example.h en secrets.h et y recopier AppEUI et AppKey (console TTN).
// Carte : Arduino Leonardo.
//
// Lignes envoyées par USB (115200 bauds, une ligne = un saut de ligne \n) :
//   123        mesure de l'ECG (0 à 1023)
//   #L texte   journal LoRa (jonction, envois, messages reçus)
//   #T 50 120  seuils d'alerte (bas, haut) reçus ou chargés au démarrage
//   #S ...     état toutes les 10 s : pouls, catégorie, irrégulier, signal perdu, état LoRa, envois
//
// Format d'origine (PROTOCOLE_PI 0, n'est plus utilisé ; le format actif est décrit plus bas) :
// Message montant (port 1), 7 octets :
//   0 pouls moyen | 1 drapeaux | 2 pouls min | 3 pouls max | 4 RMSSD (ms) | 5 seuil bas | 6 seuil haut
// Drapeaux : 0x01 bradycardie, 0x02 tachycardie, 0x04 irrégulier, 0x08 pause,
//            0x10 signal perdu ou électrode décrochée, 0x80 message déclenché par un événement
// Message descendant (port 2), 2 octets : seuil bas, seuil haut (bpm).

#include <EEPROM.h>
#include <avr/pgmspace.h>
#include "secrets.h"

// 1 = parler comme l'ancien serveur du Pi (dossier holter-ecg, Node + InfluxDB) :
//   message montant de 6 octets (port 1) : pouls moyen, min, max, drapeaux, seuil bas, seuil haut
//   drapeaux : 1 bradycardie, 2 tachycardie, 4 irrégulier, 8 pas de signal ou pause
//   message descendant (port 1) : seuil bas, seuil haut
//   lignes USB en plus : HR,bpm,drapeaux  SEUILS,bas,haut  JOIN,0|1  DEVEUI,hex  TX,1|-1
// 0 = format d'origine décrit plus haut (7 octets, descendant sur le port 2).
#define PROTOCOLE_PI 1

// Cadence des messages LoRa. Usage normal : un résumé toutes les 5 min (TTN limite le temps
// d'émission à environ 30 s par jour et par appareil).
// MODE_DEMO 1 : pendant les 10 minutes qui suivent chaque démarrage de la carte (branchement,
// rechargement du programme), un résumé toutes les 30 s, pour vérifier ou montrer le système.
// MODE_DEMO 0 : toujours 5 min.
#define MODE_DEMO 1
const uint32_t DUREE_RAPIDE_MS = 600000UL;

uint32_t periodeResume(uint32_t now) {
  return (MODE_DEMO && now < DUREE_RAPIDE_MS) ? 30000UL : 300000UL;
}
uint32_t espacementEvt(uint32_t now) {
  return (MODE_DEMO && now < DUREE_RAPIDE_MS) ? 15000UL : 60000UL;
}

// 1 si la carte AD8232 est branchée avec ses sorties LO+ et LO- (électrode décrochée)
#define AVEC_AD8232 0
const uint8_t PIN_ECG = A0;
const uint8_t PIN_LO_PLUS = 10;
const uint8_t PIN_LO_MOINS = 11;

const uint16_t PERIODE_ECH_US = 2778;  // 360 Hz

const uint8_t F_BRADY = 0x01, F_TACHY = 0x02, F_IRREG = 0x04, F_PAUSE = 0x08, F_SIGNAL = 0x10, F_EVENT = 0x80;

// ------------------------------------------------------------------------------------------
// Seuils d'alerte (conservés en EEPROM)
// ------------------------------------------------------------------------------------------
uint8_t seuilBas = 60;
uint8_t seuilHaut = 100;

void chargerSeuils() {
  if (EEPROM.read(0) == 0xA5) {
    uint8_t b = EEPROM.read(1), h = EEPROM.read(2);
    if (b >= 20 && b <= 100 && h >= 80 && h <= 250 && b < h) {
      seuilBas = b;
      seuilHaut = h;
    }
  }
}

// ------------------------------------------------------------------------------------------
// Sortie USB groupée en paquets (une seule écriture par paquet : bien plus rapide)
// ------------------------------------------------------------------------------------------
// File d'attente de 480 octets : tout est écrit dès que la prise USB a de la place, rien n'est jeté
// tant que la file n'est pas pleine (sur le Raspberry Pi 2, la prise libère sa place plus lentement
// que sur un PC).
const uint16_t USB_FILE = 480;
uint8_t usbFile[USB_FILE];
uint16_t usbDebut = 0, usbFin = 0, usbCompte = 0;
uint16_t usbPerdus = 0;

void usbAjouter(const char *s, uint8_t n) {
  for (uint8_t i = 0; i < n; i++) {
    if (usbCompte >= USB_FILE) {
      usbPerdus++;
      return;
    }
    usbFile[usbFin] = s[i];
    usbFin = (usbFin + 1) % USB_FILE;
    usbCompte++;
  }
}

void usbPompe() {  // à appeler à chaque tour de boucle
  if (usbCompte == 0) return;
  // Attention : ne jamais tester "if (Serial)" ici : sur la Leonardo, cela attend 10 ms à chaque appel.
  if (!USBDevice.configured()) {  // aucun ordinateur branché : on vide la file
    usbDebut = usbFin = usbCompte = 0;
    return;
  }
  int libre = Serial.availableForWrite();
  while (libre > 0 && usbCompte > 0) {
    uint16_t n = usbCompte;
    if (n > (uint16_t)libre) n = libre;
    if (n > (uint16_t)(USB_FILE - usbDebut)) n = USB_FILE - usbDebut;
    Serial.write(&usbFile[usbDebut], n);
    usbDebut = (usbDebut + n) % USB_FILE;
    usbCompte -= n;
    libre -= n;
  }
}

void usbEchantillon(uint16_t v) {
  char t[6];
  uint8_t n = 0;
  if (v == 0) t[n++] = '0';
  while (v > 0) {
    t[n++] = '0' + (v % 10);
    v /= 10;
  }
  char o[6];
  for (uint8_t i = 0; i < n; i++) o[i] = t[n - 1 - i];
  o[n++] = '\n';
  usbAjouter(o, n);
}

void usbLigne(const char *s) {  // s en RAM, doit tenir en 55 caractères
  uint8_t n = strlen(s);
  if (n > 55) n = 55;
  usbAjouter(s, n);
  usbAjouter("\n", 1);
}

void usbLigneP(PGM_P s) {  // s en mémoire programme
  char l[56];
  strncpy_P(l, s, sizeof(l) - 1);
  l[sizeof(l) - 1] = 0;
  usbLigne(l);
}

// ------------------------------------------------------------------------------------------
// Rythme cardiaque : détection des pics R, intervalles R-R, catégories
// ------------------------------------------------------------------------------------------
int16_t baseQ = 120 * 16;  // niveau de base du signal (moyenne lente), multiplié par 16
int16_t ampl = 150;        // amplitude moyenne des derniers pics R
bool enPic = false;
int16_t pkVal = 0;
uint32_t pkTime = 0, pkDebut = 0;

bool aBattement = false;
uint32_t dernierBattement = 0;
uint16_t rr[30];
uint8_t rrN = 0, rrTete = 0;

uint8_t categorie = 0;  // 0 inconnue, 1 normale, 2 bradycardie, 3 tachycardie
uint8_t candidate = 0, candidateN = 0;
bool irregulier = false;
uint8_t irrN = 0, regN = 0;
bool pauseEnCours = false;
bool pauseMemo = false;      // une pause a eu lieu depuis le dernier envoi
bool signalPerdu = false;

uint16_t nbBattements = 0;
uint32_t sommeFc = 0;
uint16_t nFc = 0;
uint8_t fcMinP = 255, fcMaxP = 0;

int16_t blocMin = 1023, blocMax = 0;
uint32_t blocDebut = 0;

bool evtEnAttente = false;

float fcCourante() {
  if (rrN < 4) return 0;
  uint8_t k = rrN >= 5 ? 5 : rrN;
  uint32_t s = 0;
  for (uint8_t i = 1; i <= k; i++) s += rr[(rrTete + 30 - i) % 30];
  return 60000.0 * k / s;
}

void metriquesRR(float &moy, float &rmssd) {
  moy = 0;
  rmssd = 0;
  if (rrN < 2) return;
  uint32_t s = 0;
  float sq = 0;
  for (uint8_t i = 0; i < rrN; i++) {
    uint16_t v = rr[(rrTete + 30 - rrN + i) % 30];
    s += v;
    if (i > 0) {
      int16_t d = (int16_t)v - (int16_t)rr[(rrTete + 30 - rrN + i - 1) % 30];
      sq += (float)d * d;
    }
  }
  moy = (float)s / rrN;
  rmssd = sqrt(sq / (rrN - 1));
}

void nouveauBattement(uint32_t t, int16_t amp) {
  ampl = (ampl * 3 + constrain(amp, 60, 700)) / 4;
  if (aBattement) {
    uint32_t dt = t - dernierBattement;
    if (dt > 5000UL) {
      rrN = 0;  // reprise après une longue perte : on repart de zéro
    } else if (dt > 2000UL) {
      if (!pauseEnCours) {
        pauseMemo = true;
        evtEnAttente = true;
        usbLigneP(PSTR("#L pause"));
      }
    } else {
      rr[rrTete] = (uint16_t)dt;
      rrTete = (rrTete + 1) % 30;
      if (rrN < 30) rrN++;
    }
  }
  pauseEnCours = false;
  aBattement = true;
  dernierBattement = t;
  nbBattements++;

  float fc = fcCourante();
  if (fc <= 0) return;
  uint8_t f = fc > 250 ? 250 : (uint8_t)(fc + 0.5);
  sommeFc += f;
  nFc++;
  if (f < fcMinP) fcMinP = f;
  if (f > fcMaxP) fcMaxP = f;

  uint8_t cat = f < seuilBas ? 2 : (f > seuilHaut ? 3 : 1);
  if (cat == categorie) {
    candidateN = 0;
  } else {
    if (cat == candidate) {
      candidateN++;
    } else {
      candidate = cat;
      candidateN = 1;
    }
    if (categorie == 0 || candidateN >= 3) {  // 3 battements de suite pour changer
      bool premiere = (categorie == 0);
      categorie = cat;
      candidateN = 0;
      if (!premiere) evtEnAttente = true;
    }
  }

  if (rrN >= 8) {
    float moy, rm;
    metriquesRR(moy, rm);
    float ratio = moy > 0 ? rm / moy : 0;
    if (!irregulier) {
      irrN = ratio > 0.15 ? irrN + 1 : 0;
      if (irrN >= 5) {
        irregulier = true;
        irrN = 0;
        evtEnAttente = true;
      }
    } else {
      regN = ratio < 0.10 ? regN + 1 : 0;
      if (regN >= 5) {
        irregulier = false;
        regN = 0;
        evtEnAttente = true;
      }
    }
  }
}

void detection(int16_t x, uint32_t t) {
  int16_t b = baseQ >> 4;
  int16_t seuil = b + (ampl * 9) / 20;
  if (!enPic) {
    if (x > seuil && (!aBattement || (t - dernierBattement) > 250UL)) {
      enPic = true;
      pkVal = x;
      pkTime = t;
      pkDebut = t;
    } else {
      baseQ += (((int16_t)x << 4) - baseQ) >> 8;
    }
  } else {
    if (x > pkVal) {
      pkVal = x;
      pkTime = t;
    }
    if (x < seuil || (t - pkDebut) > 400UL) {
      enPic = false;
      int16_t amp = pkVal - b;
      if (amp >= 60 && !signalPerdu) nouveauBattement(pkTime, amp);
    }
  }
}

void surveillerSignal(int16_t x, uint32_t t) {
  if (x < blocMin) blocMin = x;
  if (x > blocMax) blocMax = x;
  if (t - blocDebut >= 3000UL) {
    bool plat = (blocMax - blocMin) < 60;
    if (plat != signalPerdu) {
      signalPerdu = plat;
      evtEnAttente = true;
      usbLigneP(plat ? PSTR("#L signal perdu") : PSTR("#L signal retrouve"));
      if (plat) {
        aBattement = false;
        rrN = 0;
        enPic = false;
      }
    }
    blocMin = 1023;
    blocMax = 0;
    blocDebut = t;
  }
}

void surveillerPause(uint32_t t) {
  if (aBattement && !signalPerdu && !pauseEnCours && (t - dernierBattement) > 3000UL) {
    pauseEnCours = true;
    pauseMemo = true;
    evtEnAttente = true;
    usbLigneP(PSTR("#L pause"));
  }
}

// ------------------------------------------------------------------------------------------
// Modem LoRa RN2483 (Serial1), piloté sans bloquer
// ------------------------------------------------------------------------------------------
const char i00[] PROGMEM = "sys reset";
const char i01[] PROGMEM = "sys get hweui";
const char i02[] PROGMEM = "mac reset 868";
const char i03[] PROGMEM = "mac set deveui %D";
const char i04[] PROGMEM = "mac set adr off";
const char i05[] PROGMEM = "mac set appeui %A";
const char i06[] PROGMEM = "mac set appkey %K";
const char i07[] PROGMEM = "mac set rx2 3 869525000";
const char i08[] PROGMEM = "mac set ch drrange 1 0 6";
const char i09[] PROGMEM = "mac set ch dcycle 0 299";
const char i10[] PROGMEM = "mac set ch dcycle 1 299";
const char i11[] PROGMEM = "mac set ch dcycle 2 299";
const char i12[] PROGMEM = "mac set ch freq 3 867100000";
const char i13[] PROGMEM = "mac set ch drrange 3 0 5";
const char i14[] PROGMEM = "mac set ch dcycle 3 499";
const char i15[] PROGMEM = "mac set ch status 3 on";
const char i16[] PROGMEM = "mac set ch freq 4 867300000";
const char i17[] PROGMEM = "mac set ch drrange 4 0 5";
const char i18[] PROGMEM = "mac set ch dcycle 4 499";
const char i19[] PROGMEM = "mac set ch status 4 on";
const char i20[] PROGMEM = "mac set ch freq 5 867500000";
const char i21[] PROGMEM = "mac set ch drrange 5 0 5";
const char i22[] PROGMEM = "mac set ch dcycle 5 499";
const char i23[] PROGMEM = "mac set ch status 5 on";
const char i24[] PROGMEM = "mac set ch freq 6 867700000";
const char i25[] PROGMEM = "mac set ch drrange 6 0 5";
const char i26[] PROGMEM = "mac set ch dcycle 6 499";
const char i27[] PROGMEM = "mac set ch status 6 on";
const char i28[] PROGMEM = "mac set ch freq 7 867900000";
const char i29[] PROGMEM = "mac set ch drrange 7 0 5";
const char i30[] PROGMEM = "mac set ch dcycle 7 499";
const char i31[] PROGMEM = "mac set ch status 7 on";
const char i32[] PROGMEM = "mac set pwridx 1";
const char i33[] PROGMEM = "mac set retx 7";
const char i34[] PROGMEM = "mac set dr 5";

const char *const INIT_CMDS[] PROGMEM = {i00, i01, i02, i03, i04, i05, i06, i07, i08, i09, i10, i11,
                                         i12, i13, i14, i15, i16, i17, i18, i19, i20, i21, i22, i23,
                                         i24, i25, i26, i27, i28, i29, i30, i31, i32, i33, i34};
const uint8_t NB_INIT = sizeof(INIT_CMDS) / sizeof(INIT_CMDS[0]);

enum LoraEtat : uint8_t { L_INIT, L_ATTENTE_REINIT, L_JOIN_CMD, L_JOIN_ATT, L_ATTENTE_JOIN, L_PRET, L_TX_CMD, L_TX_FIN };
LoraEtat lora = L_INIT;
uint8_t initEtape = 0;
uint32_t loraT0 = 0;
uint32_t attenteJoinMs = 10000UL;
uint8_t joinEchecs = 0;
char devEui[17] = "";
char rxLigne[48];
uint8_t rxLen = 0;

char txHex[15];            // message à envoyer, en hexadécimal
bool txAttente = false;    // un message est prêt à partir
uint32_t txApres = 0;      // pas avant cet instant
uint32_t dernierEnvoi = 0;
uint32_t dernierResume = 0;
bool premierEnvoiFait = false;
uint16_t nbEnvois = 0;

void loraCommande(const char *s) {
  Serial1.print(s);
  Serial1.print("\r\n");
}

void loraCommandeInit(uint8_t i) {
  char buf[64];
  PGM_P p = (PGM_P)pgm_read_word(&INIT_CMDS[i]);
  uint8_t n = 0;
  char c;
  while ((c = pgm_read_byte(p++)) && n < sizeof(buf) - 1) {
    if (c == '%') {
      char k = pgm_read_byte(p++);
      const char *src = (k == 'D') ? devEui : (k == 'A') ? appEui : appKey;
      while (*src && n < sizeof(buf) - 1) buf[n++] = *src++;
    } else {
      buf[n++] = c;
    }
  }
  buf[n] = 0;
  loraCommande(buf);
  loraT0 = millis();
}

void loraLancerJoin() {
  loraCommande("mac join otaa");
  lora = L_JOIN_CMD;
  loraT0 = millis();
}

void loraAttendreJoin(uint32_t ms) {
  lora = L_ATTENTE_JOIN;
  attenteJoinMs = ms;
  loraT0 = millis();
}

void loraErreurInit() {
  usbLigneP(PSTR("#L erreur init modem"));
  lora = L_ATTENTE_REINIT;
  loraT0 = millis();
}

uint8_t valHex(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return 0;
}

void appliquerSeuils(uint8_t bas, uint8_t haut) {
  if (bas < 20 || bas > 100 || haut < 80 || haut > 250 || bas >= haut) {
    usbLigneP(PSTR("#L seuils refuses"));
    return;
  }
  seuilBas = bas;
  seuilHaut = haut;
  EEPROM.update(0, 0xA5);
  EEPROM.update(1, bas);
  EEPROM.update(2, haut);
  char l[24];
  snprintf_P(l, sizeof(l), PSTR("#T %u %u"), bas, haut);
  usbLigne(l);
}

void traiterDownlink(const char *l) {  // "mac_rx 2 3278"
  const char *p = strchr(l, ' ');
  if (!p) return;
  uint8_t port = atoi(++p);
  p = strchr(p, ' ');
  if (!p) return;
  p++;
  uint8_t b[4];
  uint8_t n = 0;
  while (p[0] && p[1] && n < 4) {
    b[n++] = (valHex(p[0]) << 4) | valHex(p[1]);
    p += 2;
  }
  char log[32];
  snprintf_P(log, sizeof(log), PSTR("#L rx port %u, %u octets"), port, n);
  usbLigne(log);
#if PROTOCOLE_PI
  if ((port == 1 || port == 2) && n >= 2) appliquerSeuils(b[0], b[1]);
#else
  if (port == 2 && n >= 2) appliquerSeuils(b[0], b[1]);
#endif
}

bool reponseInitOk(const char *l) {
  if (initEtape == 0) return strncmp(l, "RN2", 3) == 0;
  if (initEtape == 1) {
    if (strlen(l) == 16) {
      strcpy(devEui, l);
      return true;
    }
    return false;
  }
  return strcmp(l, "ok") == 0;
}

void loraLigne(const char *l) {
  switch (lora) {
    case L_INIT:
      if (reponseInitOk(l)) {
        initEtape++;
        if (initEtape >= NB_INIT) {
          usbLigneP(PSTR("#L modem pret, jonction..."));
          loraLancerJoin();
        } else {
          loraCommandeInit(initEtape);
        }
      } else if (initEtape > 0) {
        char d[56];
        snprintf_P(d, sizeof(d), PSTR("#L init %u : %.30s"), initEtape, l);
        usbLigne(d);
        loraErreurInit();
      }
      break;
    case L_JOIN_CMD:
      if (strcmp(l, "ok") == 0) {
        lora = L_JOIN_ATT;
        loraT0 = millis();
      } else {
        loraAttendreJoin(10000UL);
      }
      break;
    case L_JOIN_ATT:
      if (strcmp(l, "accepted") == 0) {
        lora = L_PRET;
        joinEchecs = 0;
        usbLigneP(PSTR("#L jonction acceptee"));
#if PROTOCOLE_PI
        usbLigneP(PSTR("JOIN,1"));
#endif
      } else if (strcmp(l, "denied") == 0) {
        if (joinEchecs < 8) joinEchecs++;
        usbLigneP(PSTR("#L jonction refusee"));
#if PROTOCOLE_PI
        usbLigneP(PSTR("JOIN,0"));
#endif
        loraAttendreJoin(15000UL * joinEchecs);
      }
      break;
    case L_TX_CMD:
      if (strcmp(l, "ok") == 0) {
        lora = L_TX_FIN;
        loraT0 = millis();
      } else if (strcmp(l, "not_joined") == 0 || strcmp(l, "keys_not_init") == 0 || strncmp(l, "frame_counter", 13) == 0) {
        usbLigneP(PSTR("#L nouvelle jonction"));
        loraAttendreJoin(2000UL);
      } else {
        txApres = millis() + 10000UL;  // occupé, canal indisponible... on réessaie plus tard
        lora = L_PRET;
      }
      break;
    case L_TX_FIN:
      if (strcmp(l, "mac_tx_ok") == 0) {
        txAttente = false;
        dernierEnvoi = millis();
        nbEnvois++;
        usbLigneP(PSTR("#L envoi ok"));
#if PROTOCOLE_PI
        usbLigneP(PSTR("TX,1"));
#endif
        lora = L_PRET;
      } else if (strncmp(l, "mac_rx", 6) == 0) {
        txAttente = false;
        dernierEnvoi = millis();
        nbEnvois++;
#if PROTOCOLE_PI
        usbLigneP(PSTR("TX,1"));
#endif
        traiterDownlink(l);
        lora = L_PRET;
      } else if (strcmp(l, "mac_err") == 0) {
        usbLigneP(PSTR("#L envoi echoue"));
#if PROTOCOLE_PI
        usbLigneP(PSTR("TX,-1"));
#endif
        txApres = millis() + 10000UL;
        lora = L_PRET;
      }
      break;
    default:
      break;
  }
}

void loraLire() {
  while (Serial1.available()) {
    char c = Serial1.read();
    if (c == '\r') continue;
    if (c == '\n') {
      rxLigne[rxLen] = 0;
      if (rxLen > 0) loraLigne(rxLigne);
      rxLen = 0;
    } else if (rxLen < sizeof(rxLigne) - 1) {
      rxLigne[rxLen++] = c;
    }
  }
}

void loraTache(uint32_t now) {
  switch (lora) {
    case L_INIT:
      if (now - loraT0 > 4000UL) loraErreurInit();
      break;
    case L_ATTENTE_REINIT:
      if (now - loraT0 > 5000UL) {
        initEtape = 0;
        lora = L_INIT;
        loraCommandeInit(0);
      }
      break;
    case L_JOIN_CMD:
      if (now - loraT0 > 5000UL) loraAttendreJoin(10000UL);
      break;
    case L_JOIN_ATT:
      if (now - loraT0 > 30000UL) loraAttendreJoin(10000UL);
      break;
    case L_ATTENTE_JOIN:
      if (now - loraT0 > attenteJoinMs) loraLancerJoin();
      break;
    case L_PRET:
      if (txAttente && (int32_t)(now - txApres) >= 0) {
        char cmd[32];
        snprintf_P(cmd, sizeof(cmd), PSTR("mac tx uncnf 1 %s"), txHex);
        loraCommande(cmd);
        lora = L_TX_CMD;
        loraT0 = now;
      }
      break;
    case L_TX_CMD:
      if (now - loraT0 > 5000UL) {
        txApres = now + 10000UL;
        lora = L_PRET;
      }
      break;
    case L_TX_FIN:
      if (now - loraT0 > 20000UL) {
        usbLigneP(PSTR("#L pas de reponse du modem"));
        txApres = now + 10000UL;
        lora = L_PRET;
      }
      break;
  }
}

// ------------------------------------------------------------------------------------------
// Préparation des messages montants
// ------------------------------------------------------------------------------------------
void preparerMessage(bool evenement) {
  uint8_t fcMoy = 0, fcMin = 0, fcMax = 0;
  if (nFc > 0) {
    fcMoy = sommeFc / nFc;
    fcMin = fcMinP;
    fcMax = fcMaxP;
  }
  float moy, rm;
  metriquesRR(moy, rm);
  uint8_t rmssd = rm > 255 ? 255 : (uint8_t)rm;
  uint8_t flags = 0;
  if (categorie == 2) flags |= F_BRADY;
  if (categorie == 3) flags |= F_TACHY;
  if (irregulier) flags |= F_IRREG;
  if (pauseMemo) flags |= F_PAUSE;
  bool electrode = false;
#if AVEC_AD8232
  electrode = digitalRead(PIN_LO_PLUS) || digitalRead(PIN_LO_MOINS);
#endif
  if (signalPerdu || electrode) flags |= F_SIGNAL;
  if (evenement) flags |= F_EVENT;
#if PROTOCOLE_PI
  uint8_t fPi = flags & (F_BRADY | F_TACHY | F_IRREG);
  if (flags & (F_PAUSE | F_SIGNAL)) fPi |= 8;
  uint8_t p[6] = {fcMoy, fcMin, fcMax, fPi, seuilBas, seuilHaut};
  const uint8_t NP = 6;
#else
  uint8_t p[7] = {fcMoy, flags, fcMin, fcMax, rmssd, seuilBas, seuilHaut};
  const uint8_t NP = 7;
#endif
  const char H[] = "0123456789ABCDEF";
  for (uint8_t i = 0; i < NP; i++) {
    txHex[2 * i] = H[p[i] >> 4];
    txHex[2 * i + 1] = H[p[i] & 15];
  }
  txHex[2 * NP] = 0;
  txAttente = true;
  txApres = 0;
  sommeFc = 0;
  nFc = 0;
  fcMinP = 255;
  fcMaxP = 0;
  pauseMemo = false;
  evtEnAttente = false;
  char l[32];
  snprintf_P(l, sizeof(l), PSTR("#L message %s"), evenement ? "evenement" : "resume");
  usbLigne(l);
}

void planifierEnvois(uint32_t now) {
  if (lora != L_PRET || txAttente) return;
  if (!premierEnvoiFait && (rrN >= 5 || signalPerdu)) {
    premierEnvoiFait = true;
    dernierResume = now;
    preparerMessage(false);
    return;
  }
  if (premierEnvoiFait && (now - dernierResume) >= periodeResume(now)) {
    dernierResume = now;
    preparerMessage(false);
    return;
  }
  if (evtEnAttente && premierEnvoiFait && (now - dernierEnvoi) >= espacementEvt(now)) {
    dernierResume = now;
    preparerMessage(true);
  }
}

// ------------------------------------------------------------------------------------------
// Programme principal
// ------------------------------------------------------------------------------------------
uint32_t prochainEch = 0;
uint32_t dernierEtat = 0;

void echantillon() {
  int16_t x = analogRead(PIN_ECG);
  uint32_t t = millis();
  usbEchantillon(x);
  detection(x, t);
  surveillerSignal(x, t);
}

#if PROTOCOLE_PI
// Lignes lues par le serveur du Pi : pouls toutes les 0,75 s, état de la carte toutes les 30 s
uint32_t dernierHr = 0, dernierSt = 0;

void lignesPi(uint32_t now) {
  char l[40];
  if (now - dernierHr >= 750UL) {
    dernierHr = now;
    uint8_t f = 0;
    if (categorie == 2) f |= 1;
    if (categorie == 3) f |= 2;
    if (irregulier) f |= 4;
    if (signalPerdu) f |= 8;
    snprintf_P(l, sizeof(l), PSTR("HR,%u,%u"), (uint16_t)(fcCourante() + 0.5), f);
    usbLigne(l);
  }
  if (now - dernierSt >= 30000UL) {
    dernierSt = now;
    snprintf_P(l, sizeof(l), PSTR("SEUILS,%u,%u"), seuilBas, seuilHaut);
    usbLigne(l);
    if (devEui[0]) {
      snprintf_P(l, sizeof(l), PSTR("DEVEUI,%s"), devEui);
      usbLigne(l);
    }
    usbLigneP(lora >= L_PRET ? PSTR("JOIN,1") : PSTR("JOIN,0"));
  }
}
#endif

void etatPeriodique(uint32_t now) {
#if PROTOCOLE_PI
  lignesPi(now);
#endif
  if (now - dernierEtat < 10000UL) return;
  dernierEtat = now;
  float fc = fcCourante();
  char l[56];
  snprintf_P(l, sizeof(l), PSTR("#S %u %u %u %u %u %u %u"), (uint16_t)(fc + 0.5), categorie, irregulier ? 1 : 0, signalPerdu ? 1 : 0,
             (uint8_t)lora, nbEnvois, usbPerdus);
  usbLigne(l);
}

void setup() {
  Serial.begin(115200);
  Serial1.begin(57600);
#if AVEC_AD8232
  pinMode(PIN_LO_PLUS, INPUT);
  pinMode(PIN_LO_MOINS, INPUT);
#endif
  chargerSeuils();
  prochainEch = micros();
  blocDebut = millis();
  dernierEtat = millis();
  char l[24];
  snprintf_P(l, sizeof(l), PSTR("#T %u %u"), seuilBas, seuilHaut);
  usbLigne(l);
  loraCommandeInit(0);
}

void loop() {
  uint32_t nowUs = micros();
  if ((int32_t)(nowUs - prochainEch) >= 0) {
    if ((int32_t)(nowUs - prochainEch) > 3 * (int32_t)PERIODE_ECH_US) prochainEch = nowUs;
    prochainEch += PERIODE_ECH_US;
    echantillon();
  }
  loraLire();
  uint32_t now = millis();  // lue APRÈS loraLire(), qui peut avoir mis à jour des dates
  loraTache(now);
  surveillerPause(now);
  planifierEnvois(now);
  etatPeriodique(now);
  usbPompe();
}
