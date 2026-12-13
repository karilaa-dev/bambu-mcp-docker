import { UserError } from './errors.mjs';
import { preparePrint, slotFor } from './projects.mjs';

export const command = (section, name, params = {}) => ({ section, name, params });
export const print = (name, params) => command('print', name, params);

export function gcode(line) {
  const code = line.trim().replaceAll('\r\n', '\n');
  if (!code || /[\x00-\x08\x0b-\x1f\x7f]/.test(code)) throw new UserError('Invalid G-code.');
  if (/M\s*0*(?:112|500|501|502|997|999)(?!\d)/i.test(code)) throw new UserError('This G-code is blocked.');
  return print('gcode_line', { param: code + '\n' });
}

export function temperature({ target, temperature }) {
  const maximum = target === 'bed' ? 120 : 300;
  if (temperature > maximum || temperature < 0) throw new UserError(`Choose a temperature from 0 to ${maximum} °C.`);
  return gcode(`${target === 'bed' ? 'M140' : 'M104'} S${temperature}`);
}

export function speed({ profile, percent }) {
  if (profile) return print('print_speed', { param: String(['', 'silent', 'standard', 'sport', 'ludicrous'].indexOf(profile)) });
  if (percent == null) throw new UserError('Provide profile or percent.');
  return gcode(`M220 S${percent}`);
}

export function light({ mode, light = 'chamber_light' }) {
  return command('system', 'ledctrl', {
    led_node: light, led_mode: mode, led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0,
  });
}

export function nozzle({ diameter, nozzle_type, extruder, nozzle_id }, mqtt) {
  if (extruder != null || nozzle_id) {
    if (extruder == null || !nozzle_id) throw new UserError('Specify both extruder and nozzle_id for a dual extruder.');
    return print('set_nozzle', { diameter, id: extruder, type: nozzle_id, wear: 0 });
  }
  return command('system', 'set_accessories', {
    accessory_type: 'nozzle', nozzle_diameter: diameter, nozzle_type: nozzle_type || mqtt.cachedStatus()?.nozzle_type,
  });
}

export function changeFilament({ tray, target_temp = -1 }) {
  return print('ams_change_filament', { ...slotFor(tray), target: tray, curr_temp: -1, tar_temp: target_temp, soft_temp: 0 });
}

export function unloadFilament({ ams_id = 0, target_temp = 210 }) {
  return print('ams_change_filament', { ams_id, slot_id: 255, target: 255, curr_temp: target_temp, tar_temp: target_temp, soft_temp: 0 });
}

export function setFilament({ tray, color, material, filament_id, setting_id = '', min_temp, max_temp }) {
  if (min_temp > max_temp) throw new UserError('min_temp cannot exceed max_temp.');
  return print('ams_filament_setting', {
    ...slotFor(tray), tray_id: tray, tray_type: material, tray_info_idx: filament_id, setting_id,
    tray_color: color.replace(/^#/, '').toUpperCase().padEnd(8, 'F'), nozzle_temp_min: min_temp, nozzle_temp_max: max_temp,
  });
}

export function dryer({ ams_id, mode, material, temperature, hours, humidity = 20, cooling_temp = 45, rotate_tray = true }) {
  if (mode === 'dry' && (!temperature || !hours || !material)) {
    throw new UserError('Drying requires the filament material, temperature and hours.');
  }
  return print('ams_filament_drying', {
    ams_id, mode: { off: 0, dry: 1, cool: 2 }[mode], filament: material || '', temp: temperature ?? 0,
    cooling_temp, duration: hours ?? 0, humidity, rotate_tray, close_power_conflict: false,
  });
}

export const calibrations = ['xcam', 'bed_leveling', 'vibration', 'motor_noise', 'nozzle_offset', 'bed', 'nozzle_clumping'];
export function calibrate({ tests }) {
  const option = tests.reduce((flags, name) => flags | (1 << calibrations.indexOf(name)), 0);
  return print('calibration', { option });
}

export function nativeCommand({ section, command: name, params_json = '{}' }) {
  if (['project_file', 'gcode_file', 'gcode_line'].includes(name)) {
    throw new UserError('Use start_print for files and send_gcode for G-code.');
  }
  let params;
  try { params = JSON.parse(params_json); }
  catch { throw new UserError('params_json must contain a JSON object.'); }
  if (!params || Array.isArray(params) || typeof params !== 'object' ||
      Object.keys(params).some(key => ['sequence_id', 'command', '__proto__', 'constructor', 'prototype'].includes(key))) {
    throw new UserError('Provide only command parameters. The connector assigns command and sequence_id.');
  }
  return command(section, name, params);
}

export async function control(printer, args, build) {
  const { mqtt } = printer;
  const { section, name, params } = build(args, mqtt);
  await mqtt.connect();
  const reply = await mqtt.command(section, name, params);
  return { printer: printer.id, reply };
}

// Keep overlapping HTTP requests from starting the same printer twice.
const starting = new Set();
export async function startPrint(printer, job) {
  if (starting.has(printer.serial)) throw new UserError('A start request is already in progress for this printer.');
  starting.add(printer.serial);
  try {
    if (job.use_ams === false && job.ams_mapping?.some(tray => tray !== -1)) {
      throw new UserError('An AMS mapping requires use_ams to be enabled.');
    }
    await printer.mqtt.connect();
    const request = await preparePrint(printer, job);
    const reply = await printer.mqtt.command('print', request.command, request.params);
    return { printer: printer.id, file: job.file, source: request.params.url ?? request.params.param, plate: request.plate, reply };
  } finally { starting.delete(printer.serial); }
}
