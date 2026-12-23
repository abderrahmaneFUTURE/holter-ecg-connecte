'use strict';
/*
 * Client MQTT 3.1.1 minimal (QoS 0) sur TLS, sans dépendance npm.
 * Juste ce qu'il faut pour The Things Network : CONNECT avec identifiants,
 * SUBSCRIBE, PUBLISH (dans les deux sens), PINGREQ et reconnexion automatique.
 *
 *   const c = new MqttLite({ host, port: 8883, username, password, topics: ['v3/app@ttn/devices/+/up'] });
 *   c.on('message', (topic, payloadBuffer) => ...);
 *   c.on('etat', (connecte, raison) => ...);
 *   c.publish(topic, chaine);
 */
const tls = require('node:tls');
const net = require('node:net');
const { EventEmitter } = require('node:events');

function longueur(n) {
  const octets = [];
  do {
    let o = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) o |= 0x80;
    octets.push(o);
  } while (n > 0);
  return Buffer.from(octets);
}

function chaine(s) {
  const b = Buffer.from(s, 'utf8');
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length);
  return Buffer.concat([l, b]);
}

function paquet(entete, ...parties) {
  const corps = Buffer.concat(parties);
  return Buffer.concat([Buffer.from([entete]), longueur(corps.length), corps]);
}

class MqttLite extends EventEmitter {
  constructor(opts) {
    super();
    this.o = { port: 8883, tls: true, keepalive: 60, clientId: `holter-${process.pid}-${Date.now() % 100000}`, topics: [], ...opts };
    this.connecte = false;
    this.arrete = false;
    this.delai = 2000;
    this.idPaquet = 1;
    this._connecter();
  }

  _connecter() {
    if (this.arrete) return;
    const { host, port } = this.o;
    const sock = this.o.tls ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    this.sock = sock;
    this.recu = Buffer.alloc(0);
    sock.setNoDelay(true);
    sock.once(this.o.tls ? 'secureConnect' : 'connect', () => {
      let drapeaux = 0x02; // clean session
      const charge = [chaine(this.o.clientId)];
      if (this.o.username) { drapeaux |= 0x80; charge.push(chaine(this.o.username)); }
      if (this.o.password) { drapeaux |= 0x40; charge.push(chaine(this.o.password)); }
      const ka = Buffer.alloc(2);
      ka.writeUInt16BE(this.o.keepalive);
      sock.write(paquet(0x10, chaine('MQTT'), Buffer.from([4, drapeaux]), ka, ...charge));
    });
    sock.on('data', (d) => this._lire(d));
    sock.on('error', (e) => { this.derniereErreur = e.message; });
    sock.on('close', () => this._perdu(this.derniereErreur || 'connexion fermée'));
  }

  _perdu(raison) {
    clearInterval(this.ping);
    if (this.connecte) this.emit('etat', false, raison);
    this.connecte = false;
    if (this.arrete) return;
    this.emit('reconnexion', this.delai, raison);
    setTimeout(() => this._connecter(), this.delai);
    this.delai = Math.min(this.delai * 2, 60000);
  }

  _lire(d) {
    this.recu = Buffer.concat([this.recu, d]);
    while (this.recu.length >= 2) {
      let mult = 1, reste = 0, i = 1, o;
      do {
        if (i >= this.recu.length) return; // longueur incomplète
        o = this.recu[i++];
        reste += (o & 0x7f) * mult;
        mult *= 128;
      } while (o & 0x80);
      if (this.recu.length < i + reste) return; // paquet incomplet
      const type = this.recu[0] >> 4;
      const qos = (this.recu[0] >> 1) & 3;
      const corps = this.recu.subarray(i, i + reste);
      this.recu = this.recu.subarray(i + reste);
      this._paquet(type, qos, corps);
    }
  }

  _paquet(type, qos, corps) {
    if (type === 2) { // CONNACK
      const code = corps[1];
      if (code !== 0) {
        const raisons = { 1: 'version refusée', 2: 'identifiant refusé', 3: 'serveur indisponible', 4: 'identifiants incorrects', 5: 'non autorisé' };
        this.derniereErreur = `connexion refusée : ${raisons[code] || code}`;
        this.sock.destroy();
        return;
      }
      this.connecte = true;
      this.delai = 2000;
      this.derniereErreur = null;
      for (const t of this.o.topics) this._souscrire(t);
      this.ping = setInterval(() => this.sock.write(Buffer.from([0xc0, 0])), (this.o.keepalive * 1000) / 2);
      this.emit('etat', true);
    } else if (type === 3) { // PUBLISH
      const lt = corps.readUInt16BE(0);
      const topic = corps.subarray(2, 2 + lt).toString('utf8');
      let debut = 2 + lt;
      if (qos > 0) {
        const id = corps.readUInt16BE(debut);
        debut += 2;
        if (qos === 1) this.sock.write(Buffer.from([0x40, 2, id >> 8, id & 0xff])); // PUBACK
      }
      this.emit('message', topic, corps.subarray(debut));
    } else if (type === 9) { // SUBACK
      if (corps[2] === 0x80) this.emit('erreur', new Error('abonnement refusé (droits de la clé API ?)'));
    }
  }

  _souscrire(topic) {
    const id = this.idPaquet++ & 0xffff || 1;
    const idb = Buffer.alloc(2);
    idb.writeUInt16BE(id);
    this.sock.write(paquet(0x82, idb, chaine(topic), Buffer.from([0])));
  }

  publish(topic, message) {
    if (!this.connecte) throw new Error('MQTT non connecté');
    this.sock.write(paquet(0x30, chaine(topic), Buffer.from(message, 'utf8')));
  }

  fermer() {
    this.arrete = true;
    clearInterval(this.ping);
    if (this.sock) this.sock.end(Buffer.from([0xe0, 0]));
  }
}

module.exports = { MqttLite };
