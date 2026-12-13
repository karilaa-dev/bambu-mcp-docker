import { crc32, deflateRawSync } from 'node:zlib';

// Small in-memory fixtures, including deliberately invalid names and duplicate entries.
export function zip(entries) {
  const records = [], directory = [];
  let offset = 0;
  for (const [path, value] of entries) {
    const name = Buffer.from(path), bytes = Buffer.from(value);
    const packed = deflateRawSync(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(2048, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50);
    index.writeUInt16LE(20, 4);
    header.copy(index, 6, 4);
    index.writeUInt32LE(offset, 42);
    directory.push(index, name);
    records.push(header, name, packed);
    offset += header.length + name.length + packed.length;
  }
  const central = Buffer.concat(directory);
  const footer = Buffer.alloc(22);
  footer.writeUInt32LE(0x06054b50);
  footer.writeUInt16LE(entries.length, 8);
  footer.writeUInt16LE(entries.length, 10);
  footer.writeUInt32LE(central.length, 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...records, central, footer]);
}

export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
export const single = [
  ['Metadata/plate_2.gcode', 'G28\n'],
  ['Metadata/plate_2.json', JSON.stringify({ filament_ids: [0], filament_colors: ['#0000ff'], bbox_objects: [{ name: 'Part 1' }] })],
  ['Metadata/plate_2.gcode.md5', 'abd500fa8a804eab8fbedb237cd57d4b'],
  ['Metadata/plate_2.png', png],
];
