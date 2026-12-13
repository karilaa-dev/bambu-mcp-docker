import { PrinterMqtt } from './protocol/mqtt.mjs';
import { savedPrinters } from './settings.mjs';
import { localPrinters, validLanPrinter } from './local-printers.mjs';
import { UserError } from './errors.mjs';

function configuration() {
  const printers = new Map();
  for (const { id, name, serialNumber, host: ip, accessCode, model } of savedPrinters()) {
    if (!id || !validLanPrinter(serialNumber, { ip, accessCode })) throw new UserError('Invalid printer in printers.json.');
    const serial = serialNumber.toUpperCase();
    printers.set(serial, { serial, id, name, ip, accessCode, model });
  }
  for (const [serial, settings] of localPrinters()) {
    const saved = printers.get(serial);
    printers.set(serial, {
      serial, id: saved?.id || `lan-${serial}`, name: saved?.name || serial,
      ip: settings.ip, accessCode: settings.accessCode, model: settings.model || saved?.model,
    });
  }
  return printers;
}

export class Fleet {
  #printers = new Map();
  #closed = false;

  constructor(cameras) { this.cameras = cameras; }

  // Keep storage and liveview available even while MQTT is disconnected.
  async refreshLan() {
    if (this.#closed) return;
    const next = configuration();
    for (const [serial, previous] of this.#printers) {
      const printer = next.get(serial);
      if (printer && previous.ip === printer.ip && previous.accessCode === printer.accessCode) {
        printer.mqtt = previous.mqtt;
      } else {
        previous.mqtt.disconnect();
        this.cameras.release(serial);
      }
    }
    for (const printer of next.values()) {
      printer.mqtt ??= new PrinterMqtt({
        host: printer.ip, port: 8883, username: 'bblp', password: printer.accessCode, deviceId: printer.serial,
      });
    }
    this.#printers = next;
    await Promise.allSettled(this.printers().map(p => p.mqtt.connect()));
  }

  printers() { return [...this.#printers.values()]; }

  select(id) {
    const printers = this.printers();
    if (!printers.length) throw new UserError('No printer configured. Connect a printer in the browser or container console.');
    const key = id?.toUpperCase();
    const matches = id ? printers.filter(p => p.id === id || p.serial === key || `LAN-${p.serial}` === key) : printers;
    if (matches.length !== 1 || id === 'all') throw new UserError('Select one printer by its ID from get_status with view "printers".');
    return matches[0];
  }

  close() {
    this.#closed = true;
    for (const printer of this.#printers.values()) printer.mqtt.disconnect();
    return this.cameras.close();
  }
}
