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
export class CloudSignInError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function reportCloudFailure(stage, err) {
  // Upstream exceptions can include response bodies. Log only the stage and HTTP status.
  const status = /\bHTTP ([1-5]\d\d)\b/.exec(err?.message)?.[1];
  console.error(`Bambu ${stage} failed${status ? ` (HTTP ${status})` : ''}.`);
}

export function createPrinterOnboarding(fleet) {
  // Two verified browsers can finish together. Install one set of credentials and MQTT clients at a time.
  let pending = Promise.resolve();
  return async (action, fields, session) => {
    const serial = session.serial || fields.serial;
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
          saveCloud({ ...session.cloud, printerModel: session.lan?.model || session.cloud.printerModel });
          const result = await syncCloudPrinters(fleet);
          if (!result.connected.includes(`cloud-${serial}`)) return 'cloud_offline';
        }
      });
      pending = apply.catch(() => {});
      return apply;
    }
    if (action === 'lan') {
      const ip = session.ip;
      const accessCode = fields.access_code;
      if (fields.model !== undefined && (typeof fields.model !== 'string' || !/^[A-Za-z0-9 _-]{0,40}$/.test(fields.model))) {
        throw new CloudSignInError(400, 'Enter a printer model such as P1S or X1 Carbon.');
      }
      const model = fields.model?.trim() || session.cloud?.printerModel || process.env.BAMBU_PRINTER_MODEL;
      if (typeof accessCode !== 'string' || !validLanPrinter(serial, { ip, accessCode })) {
        throw new Error('Invalid printer access code or LAN configuration.');
      }
      const configured = envLanPrinter();
      if (configured?.serial === serial && (configured.ip !== ip || configured.accessCode !== accessCode)) {
        throw new Error('Conflicting container LAN configuration.');
      }
      // FTPS verifies both the printer certificate and the access code without disturbing live MQTT.
      await withFtpClient({ host: ip, serialNumber: serial, accessCode }, () => {});
      session.lan = { ip, accessCode, ...(model && { model }) };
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
    const login = session.cloudLogin;
    if (action === 'cloud_verify') {
      if (typeof fields.code !== 'string' || !/^\d{6}$/.test(fields.code)) throw new CloudSignInError(400, 'Enter the six-digit verification code.');
      let result;
      try {
        result = login.tfaKey ? await loginWithTfa(login.tfaKey, fields.code, login.region) : await loginWithCode(login.email, fields.code, login.region);
      } catch (err) {
        reportCloudFailure(login.tfaKey ? 'authenticator verification' : 'email verification', err);
        throw new CloudSignInError(503, 'Bambu sign-in is unavailable. Try again shortly.');
      }
      if (result.status === 'tfa' && result.tfaKey) {
        login.tfaKey = result.tfaKey;
        return 'tfa';
      }
      if (result.reason === 'expired_code') throw new CloudSignInError(401, 'The Bambu verification code expired. Request another code.');
      if (result.status !== 'success' || !result.accessToken) throw new CloudSignInError(401, 'Bambu could not verify the code. Check the latest code and try again.');
      const username = result.username || await getAccountUsername(result.accessToken, login.region).catch(err => {
        reportCloudFailure('account ID lookup', err);
      });
      // Keep accepted credentials only in this expiring grant until printer proof and consent.
      login.candidate = { email: login.email, region: login.region, username, accessToken: result.accessToken,
        refreshToken: result.refreshToken, expiresAt: result.expiresAt };
      delete login.tfaKey;
    }
    const candidate = login.candidate;
    const devices = await listDevices(candidate.accessToken, candidate.region).catch(err => {
      reportCloudFailure('printer discovery', err);
      return null;
    });
    if (devices && !devices.some(device => device.dev_id === serial)) throw new PrinterOwnershipError();
    let username = candidate.username;
    if (action === 'cloud_account') {
      if (typeof fields.account_id !== 'string' || !/^[0-9]{1,20}$/.test(fields.account_id)) throw new CloudSignInError(400, 'Enter the numeric Bambu account ID.');
      username = `u_${fields.account_id}`;
    }
    if (!username) return;
    if (!devices || action === 'cloud_account') {
      const probe = new BambuMQTTClient({ host: mqttHostForRegion(candidate.region), port: 8883, username, password: candidate.accessToken, deviceId: serial });
      try {
        await probe.connect();
        if (!devices) {
          // A broker login alone does not prove access to the pinned printer.
          const info = await probe.getVersion();
          if (info.command !== 'get_version' || !Array.isArray(info.module) || !info.module.some(module => typeof module?.sw_ver === 'string' && module.sw_ver)) {
            throw new PrinterOwnershipError();
          }
        }
      } catch (err) {
        reportCloudFailure('MQTT printer verification', err);
        throw new CloudSignInError(401, action === 'cloud_account'
          ? 'Could not verify printer access with this account ID. Check the ID and that the printer is online.'
          : 'Bambu accepted your code. Check that the printer is online and retry the printer check.');
      } finally {
        probe.disconnect();
      }
    }
    session.cloud = { ...candidate, printerSerial: serial, printerModel: devices?.find(device => device.dev_id === serial)?.model,
      username, savedAt: new Date().toISOString() };
    delete session.cloudLogin;
  };
}
