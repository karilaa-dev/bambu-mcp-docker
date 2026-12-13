import { withFtpClient } from './protocol/ftps.mjs';
import { setCamera } from './settings.mjs';
import { envLanPrinter, validLanPrinter } from './local-printers.mjs';
import { UserError } from './errors.mjs';

export function createPrinterOnboarding(fleet) {
  return {
    async verify({ serial, ip, access_code: accessCode, model }) {
      if (model !== undefined && (typeof model !== 'string' || !/^[A-Za-z0-9 _-]{0,40}$/.test(model))) {
        throw new UserError('Enter a printer model such as X2D or P1S.');
      }
      if (!validLanPrinter(serial, { ip, accessCode })) throw new UserError('Check the printer address and eight-character access code.');
      const env = envLanPrinter();
      if (env?.serial === serial && (env.ip !== ip || env.accessCode !== accessCode)) {
        throw new UserError('These settings differ from the printer configured by the container.');
      }
      // This verifies both the serial on the certificate and the access code.
      await withFtpClient({ ip, serial, accessCode }, () => {});
      const chosen = model?.trim() || process.env.BAMBU_PRINTER_MODEL;
      return { ip, accessCode, ...(chosen && { model: chosen }) };
    },
    async save(serial, settings) {
      setCamera(serial, settings);
      await fleet.refreshLan();
    },
  };
}
