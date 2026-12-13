import { z } from 'zod';
import { publicReport } from '../errors.mjs';
import { image, printer, read, runMany, text, write } from './common.mjs';

function identity(p) {
  return { printer: p.id, name: p.name, model: p.model };
}

function errors(s) {
  const hex = value => (Number(value) >>> 0).toString(16).padStart(8, '0').toUpperCase();
  return {
    print_error: s.print_error ?? 0, fail_reason: s.fail_reason,
    hms: (s.hms || []).map(entry => ({
      ...entry, hms_code: (hex(entry.attr) + hex(entry.code)).match(/.{4}/g).join('_'),
    })),
  };
}

function spool(t) {
  return { material: t.tray_type, color: t.tray_color, remaining_percent: t.remain, profile: t.tray_info_idx };
}

function filament(s) {
  const units = (s.ams?.ams ?? []).map(unit => ({
    id: Number(unit.id), temperature_c: unit.temp, humidity_level: unit.humidity, humidity_percent: unit.humidity_raw,
    trays: (unit.tray || []).map(t => ({
      tray: Number(unit.id) >= 128 ? Number(unit.id) : Number(unit.id) * 4 + Number(t.id), ...spool(t),
    })),
  }));
  const external = Array.isArray(s.vir_slot) ? s.vir_slot : s.vt_tray ? [s.vt_tray] : [];
  return { active_tray: s.ams?.tray_now, ams_status: s.ams_status, units, external: external.map(spool) };
}

async function inspect(p, { view, fresh }) {
  await p.mqtt.connect();
  if (view === 'firmware') {
    const report = await p.mqtt.getVersion();
    return { ...identity(p), modules: report.module?.map(({ name, sw_ver, hw_ver }) => ({ name, sw_ver, hw_ver })) };
  }
  const s = await p.mqtt.status(fresh);
  const device = { ...identity(p), updated_at: s._cached_at };
  if (view === 'ams') return { ...device, ...filament(s) };
  if (view === 'errors') return { ...device, state: s.gcode_state, ...errors(s) };
  if (view === 'report') return { ...device, report: publicReport(s) };
  return {
    ...device, state: s.gcode_state, job: s.subtask_name || s.gcode_file || undefined,
    progress_percent: s.mc_percent, remaining_minutes: s.mc_remaining_time, layer: s.layer_num, total_layers: s.total_layer_num,
    nozzle_c: s.nozzle_temper, nozzle_target_c: s.nozzle_target_temper, bed_c: s.bed_temper, bed_target_c: s.bed_target_temper,
    speed_percent: s.spd_mag, lights: s.lights_report?.map(({ node, mode }) => ({ node, mode })),
    ams_units: s.ams?.ams?.length ?? 0, active_tray: s.ams?.tray_now, ...errors(s),
  };
}

export function managementTools(add, fleet, advanced) {
  const views = ['summary', 'printers', 'ams', 'errors', 'firmware'];
  if (advanced) views.push('report');
  add('get_status', 'Check print progress, temperatures and alerts. Choose a view for printers, AMS spool colors and tray IDs, errors or firmware. Omit printer for all.', {
    printer, view: z.enum(views).optional().describe('Defaults to a concise print summary. Use printers to list IDs and connection state.'),
    fresh: z.boolean().optional().describe('Request a new device report. Otherwise reuse recent telemetry.'),
  }, read, args => {
    const printers = !args.printer || args.printer === 'all' ? fleet.printers() : [fleet.select(args.printer)];
    if (!printers.length || args.view === 'printers') return {
      printers: printers.map(p => ({ ...identity(p), mqtt_connected: p.mqtt.connected, error: p.mqtt.lastError })),
    };
    return runMany(printers, p => inspect(p, args));
  });
  add('get_camera_frame', 'Show the live printer camera. Concurrent views share a stream. For a saved project thumbnail use inspect_file.', {
    printer, fresh: z.boolean().optional().describe('Wait for the next frame on the same stream. Use for a follow-up photo.'),
  }, read, async args => {
    const p = fleet.select(args.printer);
    const reportedUrl = p.mqtt.cachedStatus()?.ipcam?.rtsp_url;
    const { serial, ip, accessCode, model } = p;
    const frame = await fleet.cameras.capture({ serial, ip, accessCode, model, reportedUrl }, args.fresh);
    return { content: [image(frame.jpeg), text({ printer: p.id, captured_at: new Date(frame.at).toISOString() })] };
  });
  add('release_camera', 'Free this printer’s shared camera slot for another viewer now. Idle streams also close automatically.',
    { printer }, write, async args => {
      await fleet.cameras.release(fleet.select(args.printer).serial);
      return 'Camera slot released.';
    });
}
