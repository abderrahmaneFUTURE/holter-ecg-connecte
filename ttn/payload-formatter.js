// A coller dans la console TTN : Applications > (votre appli) > Payload formatters
// > Uplink > "Custom Javascript formatter" (et la fonction encodeDownlink dans Downlink).
// Le backend du Pi décode lui-même les octets ; ce formatter sert à lire les messages
// en clair dans la console TTN et à envoyer des seuils à la main depuis la console.

// Uplink, port 1, 6 octets : FC moy, FC min, FC max, flags, seuil bas, seuil haut
function decodeUplink(input) {
  var b = input.bytes;
  if (input.fPort !== 1 || b.length < 4) {
    return { errors: ["attendu : port 1, au moins 4 octets"] };
  }
  var flags = b[3];
  var alertes = [];
  if (flags & 1) alertes.push("bradycardie");
  if (flags & 2) alertes.push("tachycardie");
  if (flags & 4) alertes.push("rythme irrégulier");
  if (flags & 8) alertes.push("pas de signal");
  var data = { bpm: b[0], bpm_min: b[1], bpm_max: b[2], flags: flags, alertes: alertes };
  if (b.length >= 6) { data.seuil_bas = b[4]; data.seuil_haut = b[5]; }
  return { data: data };
}

// Downlink, port 1, 2 octets : seuil bas, seuil haut (bpm). Exemple : {"bas": 50, "haut": 120}
function encodeDownlink(input) {
  var bas = input.data.bas, haut = input.data.haut;
  if (!(bas >= 20 && haut <= 250 && bas < haut)) {
    return { errors: ["seuils attendus : 20 <= bas < haut <= 250"] };
  }
  return { fPort: 1, bytes: [bas, haut] };
}

function decodeDownlink(input) {
  return { data: { bas: input.bytes[0], haut: input.bytes[1] } };
}
