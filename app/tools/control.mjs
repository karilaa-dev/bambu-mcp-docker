import { z } from 'zod';
import { UserError } from '../errors.mjs';
import {
  calibrate, calibrations, changeFilament, command, control, dryer, gcode, light,
  nativeCommand, nozzle, print, setFilament, speed, startPrint, temperature, unloadFilament,
} from '../controls.mjs';
import { slotFor } from '../projects.mjs';
import { destructive, filePath, id, plate, printer, runMany, write } from './common.mjs';

const enabled = z.boolean();
const percentage = z.int().min(0).max(100);
const extruder = z.int().min(0).max(1);
const tray = z.union([z.int().min(0).max(15), z.int().min(128).max(135)]);
const ams_id = z.union([z.int().min(0).max(3), z.int().min(128).max(135)]);
const target_temp = z.int().min(0).max(300).optional();
const material = z.string().trim().min(1).max(48);
const job = {
  printer, file: filePath.describe('Sliced .3mf or .gcode filename or full path on the printer.'),
  path: filePath.optional().describe('Directory for a bare filename. Use the one returned by list_files.'),
  plate: plate.optional().describe('One-based plate index. For multiple sliced plates, choose one explicitly.'),
  ams_mapping: z.array(z.union([tray, z.literal(-1)])).min(1).max(64).optional()
    .describe('Array indexed by filament. Absolute tray IDs, -1 for external or unused.'),
  use_ams: enabled.optional(), bed_type: z.enum(['auto', 'cool_plate', 'eng_plate', 'hot_plate', 'textured_plate']).optional(),
  bed_leveling: enabled.optional(), flow_cali: enabled.optional(), vibration_cali: enabled.optional(),
  layer_inspect: enabled.optional(), timelapse: enabled.optional(), nozzle_offset_cali: enabled.optional(),
};

const profiles = z.enum(['silent', 'standard', 'sport', 'ludicrous']);

export function controlTools(add, fleet, advanced) {
  const register = (name, description, fields, build, annotations = write) => {
    add(name, description, { printer, ...fields }, annotations, args => control(fleet.select(args.printer), args, build));
  };
  const { file, plate: plateNumber, ams_mapping, use_ams, bed_leveling, timelapse } = job;
  add('start_print', 'Start a sliced file already on the printer. Use its full path and the plate from inspect_file. Only start when requested.',
    advanced ? job : { printer, file, plate: plateNumber, ams_mapping, use_ams, bed_leveling, timelapse },
    destructive, args => startPrint(fleet.select(args.printer), args));

  register('control_print', 'Pause or resume the current print, or set its speed. For permanent cancellation use stop_print.', {
    action: z.enum(['pause', 'resume', 'set_speed']),
    profile: profiles.optional(), percent: z.int().min(50).max(166).optional(),
  }, args => {
    const supplied = Number(args.profile != null) + Number(args.percent != null);
    if (args.action === 'set_speed') {
      if (supplied !== 1) throw new UserError('Choose exactly one speed profile or percentage.');
      return speed(args);
    }
    if (supplied) throw new UserError('Speed parameters require set_speed.');
    return print(args.action);
  });
  register('stop_print', 'Cancel the current print permanently. Only use when cancellation is requested. A paused print can still be resumed.',
    {}, () => print('stop'), destructive);
  register('set_light', 'Turn a printer light on or off. Defaults to the chamber light used for live previews.', {
    light: z.enum(['chamber_light', 'chamber_light2', 'heatbed_light', 'work_light']).optional(), mode: z.enum(['on', 'off']),
  }, light);
  register('change_filament', 'Load an AMS tray or external holder, or unload the extruder. Check tray numbers with get_status, view ams.', {
    action: z.enum(['load', 'unload']),
    tray: z.union([tray, z.literal(254), z.literal(255)]).optional().describe('Required for load. Use the absolute tray number.'),
    ams_id: ams_id.optional().describe('Optional for unload. Defaults to 0.'), target_temp,
  }, args => {
    if (args.action === 'unload') {
      if (args.tray != null) throw new UserError('Omit tray when unloading.');
      return unloadFilament(args);
    }
    if (args.tray == null || args.ams_id != null) throw new UserError('Use tray alone to select the filament to load.');
    return changeFilament(args);
  }, destructive);

  if (!advanced) return;
  add('start_prints', 'Start one job per physical printer in parallel. Use only for an explicit multi-printer request.',
    { jobs: z.array(z.strictObject({ ...job, printer: id })).min(1).max(100) }, destructive, ({ jobs }) => {
      const requests = jobs.map(job => {
        const p = fleet.select(job.printer);
        return { id: p.id, p, job };
      });
      if (new Set(requests.map(r => r.p.serial)).size !== requests.length) throw new UserError('Specify only one job per physical printer.');
      return runMany(requests, r => startPrint(r.p, r.job));
    });
  register('skip_objects', 'Skip the given object IDs in a running multi-object print.', {
    object_ids: z.array(z.int().min(0).max(65535)).min(1).max(256),
  }, args => print('skip_objects', { obj_list: args.object_ids }), destructive);
  register('set_temperature', 'Set the nozzle (0–300 °C) or bed (0–120 °C) target. Zero turns the heater off.',
    { target: z.enum(['nozzle', 'bed']), temperature: z.number().min(0).max(300) }, temperature);
  register('set_fan', 'Set the part, auxiliary or chamber fan speed as a percentage.', {
    fan: z.enum(['part', 'auxiliary', 'chamber']), percent: percentage,
  }, ({ fan, percent }) => gcode(`M106 P${{ part: 1, auxiliary: 2, chamber: 3 }[fan]} S${Math.round(percent * 255 / 100)}`));
  register('set_nozzle', 'Set the installed nozzle diameter in mm. For dual extruders specify extruder and the firmware nozzle_id.', {
    diameter: z.union([0.2, 0.4, 0.6, 0.8].map(n => z.literal(n))),
    nozzle_type: z.enum(['hardened_steel', 'stainless_steel', 'tungsten_carbide', 'brass', 'E3D']).optional(),
    extruder: extruder.optional(), nozzle_id: z.string().regex(/^[A-Z]{2}\d{2}$/).optional(),
  }, nozzle);
  register('select_extruder', 'Select extruder 0 (primary) or 1 (secondary) on dual extruder printers.',
    { extruder }, args => print('select_extruder', { extruder_index: args.extruder }));
  register('set_recording', 'Enable or disable camera recording during printing.', { enabled, camera_id: z.int().min(0).max(3).optional() },
    args => command('camera', 'ipcam_record_set', { control: args.enabled ? 'enable' : 'disable', camera_id: args.camera_id }));
  register('set_timelapse', 'Enable or disable timelapse on compatible firmware. For a new job use start_print.timelapse.', { enabled },
    args => command('camera', 'ipcam_timelapse', { control: args.enabled ? 'enable' : 'disable' }));
  register('set_camera_resolution', 'Set the camera recording resolution when supported.', { resolution: z.enum(['720p', '1080p']) },
    args => command('camera', 'ipcam_resolution_set', { resolution: args.resolution }));

  register('set_ams_filament', 'Set a tray’s material profile, temperature range and RGB or RGBA color.', {
    tray, color: z.string().regex(/^#?[a-fA-F0-9]{6}([a-fA-F0-9]{2})?$/), material,
    filament_id: z.string().min(1).max(64), setting_id: z.string().max(128).optional(),
    min_temp: z.int().min(0).max(300), max_temp: z.int().min(0).max(300),
  }, setFilament);
  register('read_ams_rfid', 'Request a new RFID scan for one AMS tray.', { tray }, args => print('ams_get_rfid', slotFor(args.tray)));
  register('ams_control', 'Respond to a pending AMS action or filament loading prompt.',
    { action: z.enum(['resume', 'pause', 'reset', 'done', 'abort']) }, args => print('ams_control', { param: args.action }), destructive);
  register('set_ams_options', 'Configure automatic RFID scans and remaining filament estimation for the AMS units.', {
    read_on_startup: enabled, read_on_insert: enabled, estimate_remaining: enabled,
  }, args => print('ams_user_setting', {
    ams_id: -1, startup_read_option: args.read_on_startup, tray_read_option: args.read_on_insert, calibrate_remain_flag: args.estimate_remaining,
  }));
  register('set_ams_dryer', 'Control an AMS with a dryer. For drying specify material, temperature in °C and time in hours.', {
    ams_id, mode: z.enum(['dry', 'cool', 'off']), temperature: z.int().min(30).max(70).optional(), hours: z.int().min(1).max(24).optional(),
    material: material.optional(), humidity: percentage.optional(), cooling_temp: z.int().min(30).max(50).optional(), rotate_tray: enabled.optional(),
  }, dryer, destructive);

  register('set_print_option', 'Change one supported firmware print option.', {
    option: z.enum(['auto_recovery', 'auto_switch_filament', 'filament_tangle_detect', 'sound_enable', 'nozzle_blob_detect', 'air_print_detect']), enabled,
  }, args => print('print_option', { [args.option]: args.enabled, ...(args.option === 'auto_recovery' && { option: Number(args.enabled) }) }));
  register('set_ai_detection', 'Configure a supported print failure detector and its sensitivity.', {
    detector: z.enum(['spaghetti_detector', 'purgechutepileup_detector', 'nozzleclumping_detector', 'airprinting_detector']),
    enabled, sensitivity: z.enum(['low', 'medium', 'high']).optional(),
  }, args => command('xcam', 'xcam_control_set', {
    module_name: args.detector, enable: args.enabled, control: args.enabled, print_halt: true, halt_print_sensitivity: args.sensitivity ?? 'medium',
  }), destructive);
  register('calibrate', 'Run selected printer calibration routines. Check the build area is clear before starting.', {
    tests: z.array(z.enum(calibrations)).min(1).max(calibrations.length),
  }, calibrate, destructive);
  register('home_axes', 'Home all axes of one printer. Check the build area is clear.', {}, () => gcode('G28'), destructive);
  register('move_axis', 'Jog one homed axis by a relative distance in millimeters, restoring absolute mode.', {
    axis: z.enum(['X', 'Y', 'Z']), distance: z.number().min(-100).max(100).multipleOf(0.01), feedrate: z.int().min(1).max(3000).optional(),
  }, args => gcode(`G91\nG1 ${args.axis}${args.distance} F${args.feedrate ?? 600}\nG90`), destructive);
  register('send_gcode', 'Send G-code. M112, M500–M502, M997 and M999 are blocked.',
    { command: z.string().min(1).max(8192) }, args => gcode(args.command), destructive);
  register('send_lan_command', 'Expert control for additional firmware commands over LAN MQTT only. Prefer a dedicated tool. Never guess commands or parameters.', {
    section: z.enum(['print', 'system', 'info', 'camera', 'xcam']),
    command: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), params_json: z.string().max(16384).optional(),
  }, nativeCommand, destructive);
}
