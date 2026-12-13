import { readFileSync } from 'node:fs';
import { envLanPrinter, validLanPrinter } from './local-printers.mjs';
import { removePrinter, setCamera } from './settings.mjs';
import { describeError, UserError } from './errors.mjs';

const [action, serial, ip, model] = process.argv.slice(2);
try {
  if (action === 'remove') {
    if (envLanPrinter()?.serial === serial.toUpperCase()) throw new UserError('Remove this printer from the container environment.');
    removePrinter(serial.toUpperCase());
    console.error('Removed saved printer settings. Restart the container to disconnect it.');
  } else if (action === 'set') {
    const accessCode = readFileSync(0, 'utf8');
    if (!validLanPrinter(serial, { ip, accessCode })) {
      throw new UserError('Expected a printer serial, IPv4 address, and 8-character Access code.');
    }
    setCamera(serial, { ip, accessCode, ...(model?.trim() && { model: model.trim() }) });
    console.error('Saved LAN settings. Restart the container to connect the printer.');
  } else {
    throw new UserError('Unknown LAN configuration action.');
  }
} catch (err) {
  console.error(describeError(err));
  process.exitCode = 1;
}
