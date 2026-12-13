import { basename } from 'node:path';
import { z } from 'zod';
import { listFiles, listLocalFiles, upload, download, uploadAttachment, editStorage } from '../files.mjs';
import { UserError } from '../errors.mjs';
import { sharedPath } from '../paths.mjs';
import { inspectFile } from '../projects.mjs';
import { Transfers } from '../transfers.mjs';
import { destructive, filePath, image, plate, printer, read, text } from './common.mjs';

const source = z.enum(['printer', 'shared']).optional().describe('Defaults to printer storage. Use shared for the connector’s /files directory.');
const remote_path = filePath.describe('Full path on printer storage, including the filename.');
const local_path = filePath.describe('Path inside the connector’s shared /files directory.');
const overwrite = z.boolean().optional().describe('Explicitly replace an existing file. Default false.');
const background = z.boolean().optional().describe('For large files, return a transfer_id immediately and follow progress with get_transfer.');
const file = z.strictObject({
  download_url: z.string(), file_id: z.string(), mime_type: z.string().optional(), file_name: z.string().optional(),
}).describe('The attachment supplied by ChatGPT. Never invent a file ID or download URL.');

export function storageTools(add, fleet) {
  const transfers = new Transfers();
  add('list_files', 'Find files and folders on the printer or in the shared folder. Use the returned paths for previews and transfers.', {
    printer, source, path: filePath.optional().describe('Directory to list. Omit for root.'),
    search: z.string().max(256).optional().describe('Case-insensitive part of the filename.'),
    offset: z.int().min(0).optional(), limit: z.int().min(1).max(250).optional(),
  }, read, async args => {
    const result = args.source === 'shared' ? await listLocalFiles(args) : await listFiles(fleet.select(args.printer), args);
    return { source: args.source ?? 'printer', ...result };
  });

  add('inspect_file', 'Get file info, inspect sliced 3MF plates and filament, or show a saved thumbnail or PNG/JPEG. Use get_camera_frame for live pictures.', {
    printer, source, path: filePath, plate: plate.optional().describe('One-based plate number to preview.'),
    view: z.enum(['info', 'preview']).optional().describe('Default inspects a 3MF or displays an image. Use preview for details plus a thumbnail, info for size and date only.'),
    checksum: z.boolean().optional().describe('Read the entire file and include SHA-256.'),
  }, read, async args => {
    const p = args.source === 'shared' ? undefined : fleet.select(args.printer);
    const { picture, ...info } = await inspectFile(p, args);
    if (!picture) return info;
    return { content: [image(picture.bytes, picture.mimeType), text({ ...info, preview_plate: picture.plate })] };
  });

  add('upload_file', 'Copy a ChatGPT attachment or a shared .3mf, .gcode or .stl to the printer. Give exactly one of file and local_path. Uploading never starts a print.', {
    printer, file: file.optional(), local_path: local_path.optional(), remote_path: remote_path.optional(),
    overwrite, background, verify: z.boolean().optional().describe('Read back the uploaded file and compare SHA-256 in addition to size.'),
  }, { ...destructive, openWorldHint: true }, async args => {
    if (Boolean(args.file) === Boolean(args.local_path)) throw new UserError('Provide either file from ChatGPT or local_path under /files.');
    const p = fleet.select(args.printer);
    if (args.file) return transfers.run(args.background, 'upload_file', p.id, report => uploadAttachment(p, args, report));
    const local = await sharedPath(args.local_path);
    return transfers.run(args.background, 'upload_file', p.id, report => upload(p, local, args.remote_path ?? '/' + basename(local), args, report));
  }, { 'openai/fileParams': ['file'] });

  add('download_file', 'Copy one file from printer storage to the connector’s shared /files folder. The result includes its path, size and SHA-256.',
    { printer, remote_path, local_path, overwrite, background }, destructive, args => {
      const p = fleet.select(args.printer);
      return transfers.run(args.background, 'download_file', p.id, report => download(p, args, report));
    });

  add('get_transfer', 'Check a background transfer. Omit transfer_id to see recent jobs. Wait for completed before printing.',
    { transfer_id: z.uuid().optional() }, read, args => transfers.inspect(args.transfer_id));

  add('manage_files', 'Rename or delete one printer file, create a folder or remove an empty folder. Only use delete or remove_directory when explicitly requested.', {
    printer, action: z.enum(['rename', 'delete', 'create_directory', 'remove_directory']), path: filePath,
    destination: filePath.optional().describe('New unused path. Required only for rename.'),
  }, destructive, args => {
    if ((args.action === 'rename') !== Boolean(args.destination)) throw new UserError('Provide destination only for a rename.');
    const operation = { rename: 'rename_file', delete: 'delete_file' }[args.action] ?? args.action;
    return editStorage(fleet.select(args.printer), operation, args.path, args.destination);
  });
}
