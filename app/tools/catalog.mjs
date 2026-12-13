import { z } from 'zod';
import { controlTools } from './control.mjs';
import { managementTools } from './management.mjs';
import { storageTools } from './storage.mjs';
import { failure, result } from './common.mjs';

const titles = {
  get_status: 'Check printer status', get_camera_frame: 'View live camera', release_camera: 'Release camera',
  list_files: 'Browse files', inspect_file: 'Inspect a file or preview a plate', manage_files: 'Manage printer files',
  upload_file: 'Upload to printer', download_file: 'Download to shared folder', get_transfer: 'Check transfer progress',
  start_print: 'Start a print', control_print: 'Pause, resume or change speed', stop_print: 'Cancel print',
  set_light: 'Switch printer light', change_filament: 'Load or unload filament',
};

export function toolCatalog(fleet, { profile = 'standard', oauth = false } = {}) {
  if (!['standard', 'read-only', 'advanced'].includes(profile)) {
    throw new Error('BAMBU_TOOL_PROFILE must be standard, read-only or advanced.');
  }
  const definitions = new Map();
  const advanced = profile === 'advanced';
  function add(name, description, fields, annotations, execute, metadata) {
    // Unavailable tools are never registered, including direct calls by name.
    if (profile === 'read-only' && (!annotations.readOnlyHint || name === 'get_transfer')) return;
    if (definitions.has(name)) throw new Error('Duplicate tool ' + name);
    const _meta = {
      ...(oauth && { securitySchemes: [{ type: 'oauth2', scopes: ['bambu.mcp'] }] }),
      ...metadata,
    };
    const title = titles[name] ?? (name[0].toUpperCase() + name.slice(1)).replaceAll('_', ' ');
    definitions.set(name, {
      config: { title, description, inputSchema: z.strictObject(fields), annotations, ...(Object.keys(_meta).length && { _meta }) },
      async call(args) {
        try { return result(await execute(args)); }
        catch (err) { return failure(err); }
      },
    });
  }
  managementTools(add, fleet, advanced);
  storageTools(add, fleet);
  controlTools(add, fleet, advanced);
  return definitions;
}
