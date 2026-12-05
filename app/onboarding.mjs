import { getAccountUsername, listDevices, loginWithCode, loginWithTfa, requestEmailCode } from './dist/bambu-cloud.js';
import { setCamera } from './dist/camera-store.js';
import { mqttHostForRegion, saveCloud } from './dist/cloud-store.js';
import { BambuMQTTClient } from './dist/mqtt-client.js';
import { setLocalPrinters } from './dist/config.js';
import { withFtpClient } from './dist/ftp-client.js';
import { syncCloudPrinters } from './dist/tools/cloud.js';
import { envLanPrinter, localPrinters, validLanPrinter } from './local-printers.mjs';

export function refreshLanPrinters() {
  const printers = localPrinters().map(([serial, entry]) => ({
    id: `lan-${serial}`, name: `${serial} (LAN)`, serialNumber: serial, mode: 'lan',
    host: entry.ip, accessCode: entry.accessCode, model: entry.model,
  }));
  setLocalPrinters(printers);
  return printers;
}

export class PrinterOwnershipError extends Error {}

export function createPrinterOnboarding(fleet) {
  const serial = process.env.BAMBU_PRINTER_SERIAL;
  // Two verified browsers can finish together. Install one set of credentials and MQTT clients at a time.
  let pending = Promise.resolve();
  return async (action, fields, session) => {
    if (action === 'authorize') {
      const apply = pending.then(async () => {
        if (Date.now() >= session.expires * 1000) throw new Error('Setup expired.');
        if (session.lan) {
          setCamera(serial, session.lan);
          const config = refreshLanPrinters().find(p => p.serialNumber === serial);
          const current = fleet.getPrinter(config.id);
          if (!current?.mqtt.isConnected() || current.config.accessCode !== config.accessCode || current.config.host !== config.host) {
            // Verified FTPS remains available even while LAN MQTT is offline.
            await fleet.connectPrinter(config).catch(() => console.error('LAN MQTT could not connect.'));
          }
        }
        if (session.cloud) {
          saveCloud(session.cloud);
          const result = await syncCloudPrinters(fleet);
          if (!result.connected.includes(`cloud-${serial}`)) return 'cloud_offline';
        }
      });
      pending = apply.catch(() => {});
      return apply;
    }
    if (action === 'lan') {
      const ip = process.env.BAMBU_ONBOARDING_LAN_IP;
      const accessCode = fields.access_code;
      const model = process.env.BAMBU_PRINTER_MODEL;
      if (typeof accessCode !== 'string' || !validLanPrinter(serial, { ip, accessCode })) {
        throw new Error('Invalid printer access code or LAN configuration.');
      }
      const configured = envLanPrinter();
      if (configured?.serial === serial && (configured.ip !== ip || configured.accessCode !== accessCode)) {
        throw new Error('Conflicting container LAN configuration.');
      }
      // FTPS verifies both the printer certificate and the access code without disturbing live MQTT.
      await withFtpClient({ host: ip, serialNumber: serial, accessCode }, () => {});
      session.lan = { ip, accessCode, model };
      return;
    }
    if (action === 'cloud_send') {
      const email = typeof fields.email === 'string' && fields.email.trim();
      const region = fields.region ?? 'US';
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !['US', 'China'].includes(region)) {
        throw new Error('Invalid email or region.');
      }
      await requestEmailCode(email, region);
      session.cloudLogin = { email, region };
      return;
    }
    if (action !== 'cloud_verify' || !session.cloudLogin || typeof fields.code !== 'string' || !/^\d{6}$/.test(fields.code)) {
      throw new Error('Invalid verification request.');
    }
    const { email, region, tfaKey } = session.cloudLogin;
    const result = tfaKey ? await loginWithTfa(tfaKey, fields.code) : await loginWithCode(email, fields.code, region);
    if (result.status === 'tfa' && result.tfaKey) {
      session.cloudLogin.tfaKey = result.tfaKey;
      return 'tfa';
    }
    if (result.status !== 'success' || !result.accessToken) throw new Error('Bambu sign-in failed.');
    const devices = await listDevices(result.accessToken, region).catch(() => null);
    if (devices && !devices.some(device => device.dev_id === serial)) throw new PrinterOwnershipError();
    const username = result.username || await getAccountUsername(result.accessToken, region);
    if (!devices) {
      // A broker login alone does not demonstrate access to the pinned printer's report topic.
      const probe = new BambuMQTTClient({ host: mqttHostForRegion(region), port: 8883, username, password: result.accessToken, deviceId: serial });
      try {
        await probe.connect();
        const info = await probe.getVersion();
        if (info.command !== 'get_version' || !Array.isArray(info.module) || !info.module.some(module => typeof module?.sw_ver === 'string' && module.sw_ver)) {
          throw new PrinterOwnershipError();
        }
      } catch {
        throw new PrinterOwnershipError();
      } finally {
        probe.disconnect();
      }
    }
    session.cloud = { region, email, username, accessToken: result.accessToken, refreshToken: result.refreshToken,
      expiresAt: result.expiresAt, savedAt: new Date().toISOString() };
    delete session.cloudLogin;
  };
}
