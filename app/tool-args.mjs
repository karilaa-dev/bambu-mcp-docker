// Argument checks that stay out of the published JSON Schemas (see server.mjs).
const noControl = value => !/[\x00-\x1f\x7f]/.test(value);

export function printerFolder(value) {
  const raw = value ?? '/';
  if (!noControl(raw) || raw.includes('\\')) {
    throw new Error(`path must be a printer folder such as "/" or "/cache/" without control characters or backslashes; got ${JSON.stringify(raw).slice(0, 80)}.`);
  }
  const parts = raw.split('/').filter(Boolean);
  if (parts.some(part => part === '..' || part === '.')) throw new Error('path must not contain "." or ".." segments.');
  return parts.length ? `/${parts.join('/')}/` : '/';
}

export function printFileName(value) {
  if (!noControl(value) || /[\\/]/.test(value) || !/\.(3mf|gcode)$/i.test(value)) {
    throw new Error(`file must be a bare .gcode or .3mf file name in path (no slashes), e.g. "part.gcode.3mf"; got ${JSON.stringify(value).slice(0, 80)}.`);
  }
  return value;
}
