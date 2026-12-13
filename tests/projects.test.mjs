import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { inspectProject, matchTrays, printCommand, printPath } from '../app/projects.mjs';
import { png, single, zip } from './project-fixture.mjs';

async function project(t, entries) {
  const dir = await mkdtemp(tmpdir() + '/project-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = dir + '/project.3mf';
  await writeFile(file, zip(entries));
  return file;
}

test('3MF reports sliced plates, plate-specific objects, colors, thumbnails and checksums', async t => {
  const file = await project(t, [...single, ['Metadata/plate_1.json', '{}'], ['Metadata/plate_4.gcode', 'G1\n']]);
  const { plates, sliced_plates } = await inspectProject(file);
  assert.deepEqual(sliced_plates, [2, 4]);
  assert.equal(plates[0].sliced, false);
  assert.deepEqual(plates[1].objects, ['Part 1']);
  assert.deepEqual(plates[1].filament_colors, ['#0000ff']);
  assert.equal(plates[1].md5, single[2][1]);
  const result = await inspectProject(file, { preview: true });
  assert.equal(result.plate, 2);
  assert.deepEqual(result.bytes, png);
  assert.equal(result.mimeType, 'image/png');
  await assert.rejects(inspectProject(file, { preview: true, plate: 4 }), /no preview/);
  const unsliced = await project(t, [['Metadata/thumbnail.png', png]]);
  assert.deepEqual((await inspectProject(unsliced)).sliced_plates, []);
  assert.deepEqual((await inspectProject(unsliced, { preview: true })).bytes, png);
});

test('3MF refuses unsafe ZIP paths, duplicate plate entries, malformed previews and oversized metadata', async t => {
  await assert.rejects(inspectProject(await project(t, [['../x', 'no']])) , /3MF archive/);
  await assert.rejects(inspectProject(await project(t, [single[0], single[0]])), /Duplicate/);
  await assert.rejects(inspectProject(await project(t, [['Metadata/plate_1.png', 'not an image']]), { preview: true }), /PNG or JPEG/);
  await assert.rejects(inspectProject(await project(t, [['Metadata/plate_1.json', 'x'.repeat(2 ** 20 + 1)]])), /size limit/);
});

test('modern and legacy project commands retain firmware-specific file URLs and calibration flags', () => {
  const file = 'fixture-plate.gcode.3mf';
  for (const model of ['X2D', 'N6', 'Bambu Lab X2D', 'H2D', 'O1D', 'P2S']) {
    const { command, params } = printCommand(model, { file, plate: 3, ams_mapping: [3, 4, -1, 128] });
    assert.equal(command, 'project_file');
    assert.equal(params.url, 'ftp:///' + file, model);
    assert.equal(params.param, 'Metadata/plate_3.gcode');
    assert.deepEqual(params.ams_mapping, [3, 4, -1, 128]);
    assert.deepEqual(params.ams_mapping2, [
      { ams_id: 0, slot_id: 3 }, { ams_id: 1, slot_id: 0 }, { ams_id: 255, slot_id: 255 }, { ams_id: 128, slot_id: 0 },
    ]);
    assert.equal(params.use_ams, true);
    assert.equal(params.subtask_name, file);
    assert.ok(!('file' in params), model);
  }
  assert.equal(printCommand('X2D', { file, path: '/cache/' }).params.url, 'ftp:///cache/' + file);
  assert.equal(printCommand('H2D', { file }).params.nozzle_offset_cali, 0);
  assert.equal(printCommand('H2D', { file }).params.bed_leveling, 1);
  for (const model of ['X1C', 'BL-P001', 'P1S', 'C12', 'A1 mini', 'N1', '']) {
    const { params } = printCommand(model, { file, path: '/cache/' });
    assert.equal(params.url, 'file:///sdcard/cache/' + file, model);
    assert.equal(params.file, file);
    assert.equal(params.bed_leveling, true);
  }
  assert.equal(printCommand('P1S', { file, path: '/' }).params.url, 'file:///sdcard/' + file);
  assert.equal(printCommand('P1S', { file: '/sub/деталь.gcode' }).params.param, '/sub/деталь.gcode');
  assert.throws(() => printPath('X2D', { file: '/one/part.3mf', path: '/two' }));
  for (const file of ['../a.3mf', 'a.stl', 'a\nx.gcode', 'a.gcode/']) assert.throws(() => printPath('A1', { file }));
});

test('automatic AMS mapping uses absolute tray indexes and rejects ambiguous colors', () => {
  const plate = { filament_ids: [0, 2], filament_colors: ['#FF0000', '#00FF00'] };
  const units = [{ id: '1', tray: [{ id: '2', tray_color: 'ff0000ff' }] }, { id: 128, tray: [{ id: 0, tray_color: '00FF00FF' }] }];
  assert.deepEqual(matchTrays(plate, units), [6, -1, 128]);
  assert.throws(() => matchTrays(plate, [...units, units[0]]), /unique/);
  assert.throws(() => matchTrays(plate), /unique/);
  assert.throws(() => matchTrays(plate, null), /unique/);
  assert.throws(() => matchTrays(plate, [{ id: 0, tray: null }, null]), /unique/);
  assert.throws(() => matchTrays({ ...plate, filament_ids: [0, 0] }, units), /duplicate/);
});

test('a malformed filament ID cannot shift the color mapping for the next filament', async t => {
  const meta = { filament_ids: ['bad', 1], filament_colors: ['#ff0000', '#0000ff'] };
  const file = await project(t, [['Metadata/plate_1.json', JSON.stringify(meta)]]);
  const { plates: [plate] } = await inspectProject(file);
  assert.deepEqual(plate.filament_ids, [null, 1]);
  assert.throws(() => matchTrays(plate, [{ id: 0, tray: [{ id: 1, tray_color: 'ff0000ff' }] }]), /Specify ams_mapping/);
});
