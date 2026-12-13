import { posix as path } from 'node:path';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { buffer } from 'node:stream/consumers';
import { openPromise } from 'yauzl';
import { UserError } from './errors.mjs';
import { printFileName, remotePath, sharedPath } from './paths.mjs';
import { fileInfo, inspectRemoteFile, remoteSize, withRemoteFile } from './files.mjs';
import { withFtpClient } from './protocol/ftps.mjs';

const imageLimit = 4 * 1024 * 1024;

function image(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { mimeType: 'image/png', bytes };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { mimeType: 'image/jpeg', bytes };
  throw new UserError('No supported PNG or JPEG preview found.');
}

async function readEntry(archive, entry, max) {
  if (entry.uncompressedSize > max) throw new UserError('3MF metadata exceeds the size limit.');
  return buffer(await archive.openReadStreamPromise(entry));
}

function plateFields(meta) {
  const colors = Array.isArray(meta?.filament_colors) ? meta.filament_colors.slice(0, 64) : [];
  const ids = Array.isArray(meta?.filament_ids) ? meta.filament_ids.slice(0, 65) : [];
  const objects = Array.isArray(meta?.bbox_objects) ? meta.bbox_objects : [];
  return {
    filament_colors: colors.map(color => String(color).slice(0, 9)),
    // Never shift a color to the next filament when an ID is malformed.
    filament_ids: ids.map(id => /^\d{1,2}$/.test(String(id)) && Number(id) < 64 ? Number(id) : null),
    object_count: objects.length,
    objects: objects.slice(0, 50).map(obj => String(obj?.name ?? '').slice(0, 128)),
  };
}

// Read only bounded metadata entries from the ZIP. Neither the G-code nor
// any file paths supplied by the archive are ever extracted to disk.
export async function inspectProject(file, { preview = false, plate, withDetails = false } = {}) {
  let archive;
  try {
    archive = await openPromise(file, { autoClose: false });
    if (archive.entryCount > 10_000) throw new UserError('Too many archive entries in this project.');
    const found = new Map();
    let thumbnail;
    for await (const entry of archive.eachEntry()) {
      if (/^(?:Metadata|Thumbnails)\/thumbnail\.png$/i.test(entry.fileName)) thumbnail = entry;
      const match = /^Metadata\/plate_(\d{1,4})(?:(_small)?\.png|\.(gcode|json|gcode\.md5))$/i.exec(entry.fileName);
      if (!match) continue;
      const id = Number(match[1]);
      if (id < 1) continue;
      const data = found.get(id) || {};
      const kind = match[3]?.toLowerCase() ?? (match[2] ? 'small' : 'png');
      if (data[kind]) throw new UserError('Duplicate plate entry in 3MF.');
      data[kind] = entry;
      found.set(id, data);
    }
    if (found.size > 128) throw new UserError('Too many plates in this project.');
    const numbers = [...found.keys()].sort((a, b) => a - b);
    let picture;
    if (preview) {
      const selected = plate ?? numbers.find(i => found.get(i).png || found.get(i).small);
      const data = found.get(selected);
      const entry = data?.png ?? data?.small ?? (!plate && thumbnail);
      if (!entry) throw new UserError('The requested plate has no preview in this 3MF.');
      picture = { ...image(await readEntry(archive, entry, imageLimit)), plate: selected };
      if (!withDetails) return picture;
    }
    const plates = [];
    let remaining = 4 * 1024 * 1024;
    for (const number of numbers) {
      const data = found.get(number);
      let metadata, md5;
      if (data.json) {
        const bytes = await readEntry(archive, data.json, Math.min(remaining, 1024 * 1024));
        remaining -= bytes.length;
        try { metadata = JSON.parse(bytes); } catch { /* Sliced G-code may still be present. */ }
      }
      if (data['gcode.md5']) {
        const digest = (await readEntry(archive, data['gcode.md5'], 128)).toString().trim();
        if (/^[a-f0-9]{32}$/i.test(digest)) md5 = digest;
      }
      plates.push({ plate: number, sliced: Boolean(data.gcode?.uncompressedSize), gcode_bytes: data.gcode?.uncompressedSize,
        preview: Boolean(data.png || data.small), md5, ...plateFields(metadata) });
    }
    return { ...(picture && { picture }), plates, sliced_plates: plates.filter(p => p.sliced).map(p => p.plate) };
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('Could not read the 3MF archive. Verify the file is complete and unencrypted.');
  } finally { archive?.close(); }
}

async function localInfo(file, checksum) {
  const info = await stat(file);
  const details = { size: info.size, modified: info.mtime.toISOString(), type: 'file' };
  if (checksum) {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      details.sha256 = hash.digest('hex');
    } finally { await handle.close(); }
  }
  return details;
}

export async function inspectFile(printer, { path: input, source = 'printer', view, plate, checksum }) {
  const project = /\.3mf$/i.test(input);
  const photo = /\.(?:png|jpe?g)$/i.test(input);
  const picture = view === 'preview' || plate != null || (!view && photo);
  const shared = source === 'shared';
  const file = shared ? await sharedPath(input) : remotePath(input);
  if (plate && (!project || view === 'info')) throw new UserError('Use plate to request a preview from a 3MF project.');
  if (view === 'info' || (!project && !picture)) {
    const info = shared ? await localInfo(file, checksum) : await fileInfo(printer, file, checksum);
    return { source, path: file, ...info };
  }
  if (!project && !photo) throw new UserError('Choose a 3MF project or a PNG/JPEG for a preview.');
  const inspect = async (local, info) => {
    const data = { source, path: file, size: info.size, ...(checksum && { sha256: info.sha256 }) };
    if (project) return { ...data, ...await inspectProject(local, { preview: picture, plate, withDetails: true }) };
    if (info.size > imageLimit) throw new UserError('Select a preview file up to 4 MiB.');
    const handle = await open(local, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const bytes = await buffer(handle.createReadStream({ end: imageLimit, autoClose: false }));
      if (bytes.length > imageLimit) throw new UserError('Preview exceeds 4 MiB.');
      return { ...data, picture: image(bytes) };
    } finally { await handle.close(); }
  };
  if (shared) return inspect(file, await localInfo(file, checksum));
  return withRemoteFile(printer, file, inspect, project ? undefined : imageLimit);
}

function modelCode(model) {
  return String(model ?? '').toUpperCase().replace(/^BAMBU LAB/, '').replace(/[\s_]/g, '');
}

function legacy(model) {
  return ['', 'X1', 'X1C', 'X1CARBON', 'X1E', 'P1P', 'P1S', 'A1', 'A1MINI', 'BL-P001', 'BL-P002', 'C11', 'C12', 'C13', 'N1', 'N2S'].includes(modelCode(model));
}

export function slotFor(tray) {
  if (tray === -1) return { ams_id: 255, slot_id: 255 };
  if (tray >= 128) return { ams_id: tray, slot_id: 0 };
  return { ams_id: Math.floor(tray / 4), slot_id: tray % 4 };
}

export function printPath(model, job) {
  if (job.file.includes('/')) {
    if (job.path && remotePath(job.path, true) !== path.dirname(printFileName(job.file))) {
      throw new UserError('Provide the full file path or a separate directory and basename.');
    }
    return printFileName(job.file);
  }
  const directory = remotePath(job.path ?? (legacy(model) ? '/cache' : '/'), true);
  return printFileName(`${directory}/${job.file}`);
}

export function printCommand(model, options) {
  const file = printPath(model, options);
  const name = path.basename(file);
  const modernCalibration = /^(H2|O1|X2D|N6)/.test(modelCode(model));
  const flag = value => modernCalibration ? Number(value) : value;
  const params = {
    subtask_name: name, bed_type: options.bed_type || 'auto',
    bed_leveling: flag(options.bed_leveling ?? true), flow_cali: flag(options.flow_cali ?? false),
    vibration_cali: flag(options.vibration_cali ?? false), layer_inspect: flag(options.layer_inspect ?? false),
    timelapse: options.timelapse ?? false, use_ams: options.use_ams ?? true,
  };
  if (/\.gcode$/i.test(file)) return { command: 'gcode_file', params: { ...params, param: file } };
  const sd = legacy(model);
  const mapping = options.ams_mapping ?? [params.use_ams ? 0 : -1];
  return {
    command: 'project_file', plate: options.plate || 1,
    params: {
      ...params, param: `Metadata/plate_${options.plate || 1}.gcode`,
      url: sd ? `file:///sdcard${file}` : `ftp://${file}`,
      project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
      ...(sd && { file: name, ...(options.md5 && { md5: options.md5 }) }),
      ams_mapping: mapping, ams_mapping2: mapping.map(slotFor),
      ...(modernCalibration && { nozzle_offset_cali: Number(options.nozzle_offset_cali ?? false) }),
    },
  };
}

export function matchTrays(plate, units = []) {
  if (!plate.filament_ids.length) return;
  const ids = plate.filament_ids;
  if (ids.some(id => !Number.isInteger(id) || id < 0 || id >= 64) || new Set(ids).size !== ids.length) {
    throw new UserError('Invalid or duplicate filament IDs. Specify ams_mapping or set use_ams to false.');
  }
  const trays = [];
  for (const ams of Array.isArray(units) ? units : []) {
    if (!Array.isArray(ams?.tray) || !/^(?:[0-3]|12[89]|13[0-5])$/.test(ams.id)) continue;
    const unit = Number(ams.id);
    for (const t of ams.tray) {
      if (!/^[0-3]$/.test(t?.id)) continue;
      trays.push({ color: String(t.tray_color ?? '').slice(0, 6).toUpperCase(), id: unit >= 128 ? unit : unit * 4 + Number(t.id) });
    }
  }
  const result = Array(Math.max(...plate.filament_ids) + 1).fill(-1);
  for (const [index, id] of plate.filament_ids.entries()) {
    const color = plate.filament_colors[index]?.replace(/^#/, '').slice(0, 6).toUpperCase();
    const matches = trays.filter(t => /^[0-9A-F]{6}$/.test(color) && color === t.color);
    if (matches.length !== 1) throw new UserError('No unique AMS color match. Specify ams_mapping or set use_ams to false.');
    result[id] = matches[0].id;
  }
  return result;
}

export async function preparePrint(printer, job) {
  const chosen = { ...job };
  let file = printPath(printer.model, job);
  const selected = await withFtpClient(printer, async client => {
    if (!job.path && !job.file.includes('/')) {
      // Uploads default to root. Do not accidentally start a different
      // cached copy when both directories contain the same basename.
      const root = await client.list('/');
      const sameName = entry => !entry.isDirectory && !entry.isSymbolicLink && entry.name.toLowerCase() === job.file.toLowerCase();
      const atRoot = root.find(sameName);
      const cache = root.find(e => e.isDirectory && e.name.toLowerCase() === 'cache');
      const cached = cache && (await client.list(`/${cache.name}`)).find(sameName);
      if (atRoot && cached) throw new UserError('Both / and /cache contain this filename. Specify path.');
      if (!atRoot && !cached) throw new UserError('File not found in / or /cache. Use list_files and specify the full path.');
      if (atRoot) file = `/${atRoot.name}`;
      else if (cached) file = `/${cache.name}/${cached.name}`;
    }
    chosen.path = path.dirname(file);
    chosen.file = path.basename(file);
    if (!/\.3mf$/i.test(file) || (job.plate && (job.ams_mapping || job.use_ams === false))) {
      if (!await remoteSize(client, file)) throw new UserError('The selected file is empty.');
      return;
    }
    const project = await inspectRemoteFile(client, file, inspectProject);
    if (!project.sliced_plates.length) throw new UserError('This 3MF has no sliced plates. Slice it before printing.');
    if (!job.plate && project.sliced_plates.length > 1) {
      throw new UserError(`Choose one of the sliced plates (${project.sliced_plates.join(', ')}).`);
    }
    const plate = project.plates.find(p => p.sliced && p.plate === (job.plate ?? project.sliced_plates[0]));
    if (!plate) throw new UserError('The requested plate is not sliced in this project.');
    chosen.plate = plate.plate;
    chosen.md5 = plate.md5;
    return plate;
  });
  if (selected?.filament_ids.length && !job.ams_mapping && job.use_ams !== false) {
    // Read the current spool colors after inspection. A stale snapshot may
    // describe a tray that was changed during a large transfer.
    const status = await printer.mqtt.status(true);
    chosen.ams_mapping = matchTrays(selected, status.ams?.ams);
  }
  return printCommand(printer.model, chosen);
}
