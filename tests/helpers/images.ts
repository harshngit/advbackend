import { crc32 } from 'node:zlib';

/**
 * Tiny test images carrying the metadata the SOS upload must blank: a GPS position, the camera
 * make / model and a comment. Only structure matters (no decoder runs in tests).
 */

export const SECRET_GPS = 'GPS-18.5204N-73.8567E';
export const SECRET_DEVICE = 'iPhone-15-Pro-Max-SN-77';

/** Little-endian TIFF: Orientation = 6, Make, plus an ASCII "GPS" tag holding SECRET_GPS. */
function tiff(): Buffer {
  const make = Buffer.from(`${SECRET_DEVICE}\0`, 'latin1');
  const gps = Buffer.from(`${SECRET_GPS}\0`, 'latin1');
  const entries = 3;
  const ifdLen = 2 + entries * 12 + 4;
  const dataAt = 8 + ifdLen;
  const b = Buffer.alloc(dataAt + make.length + gps.length);
  b.write('II', 0, 'latin1');
  b.writeUInt16LE(42, 2);
  b.writeUInt32LE(8, 4);
  b.writeUInt16LE(entries, 8);
  const entry = (k: number, tag: number, type: number, count: number, value: number) => {
    const e = 10 + k * 12;
    b.writeUInt16LE(tag, e);
    b.writeUInt16LE(type, e + 2);
    b.writeUInt32LE(count, e + 4);
    b.writeUInt32LE(value, e + 8);
  };
  entry(0, 0x010f, 2, make.length, dataAt); // Make
  entry(1, 0x0112, 3, 1, 6); // Orientation (SHORT, in place)
  entry(2, 0x8825, 2, gps.length, dataAt + make.length); // "GPS" (as text, for the test)
  b.writeUInt32LE(0, 10 + entries * 12);
  make.copy(b, dataAt);
  gps.copy(b, dataAt + make.length);
  return b;
}
const seg = (marker: number, payload: Buffer) => {
  const h = Buffer.alloc(4);
  h[0] = 0xff;
  h[1] = marker;
  h.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([h, payload]);
};

/** JPEG: SOI, APP0 JFIF, APP1 Exif, APP1 XMP, COM, DQT, SOS + scan data (with FF 00), EOI. */
export function jpegWithMetadata(): Buffer {
  const scan = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0x78]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')),
    seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff()])),
    seg(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0<x:gps>${SECRET_GPS}</x:gps>`, 'latin1')),
    seg(0xfe, Buffer.from(`shot on ${SECRET_DEVICE}`, 'latin1')),
    seg(0xdb, Buffer.alloc(65, 1)),
    seg(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    scan,
    Buffer.from([0xff, 0xd9]),
  ]);
}

const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'latin1');
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
  return Buffer.concat([len, t, data, c]);
};

export function pngWithMetadata(): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    chunk('tEXt', Buffer.from(`Comment\0${SECRET_DEVICE}`, 'latin1')),
    chunk('eXIf', tiff()),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01])),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const riffChunk = (type: string, data: Buffer) => {
  const h = Buffer.alloc(8);
  h.write(type, 0, 'latin1');
  h.writeUInt32LE(data.length, 4);
  return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
};
export function webpWithMetadata(): Buffer {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x0c; // EXIF + XMP flags
  const body = Buffer.concat([
    Buffer.from('WEBP', 'latin1'),
    riffChunk('VP8X', vp8x),
    riffChunk('VP8L', Buffer.from([0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11])),
    riffChunk('EXIF', tiff()),
    riffChunk('XMP ', Buffer.from(`<x:gps>${SECRET_GPS}</x:gps>`, 'latin1')),
  ]);
  const h = Buffer.alloc(8);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}

const box = (type: string, ...parts: Buffer[]) => {
  const data = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + data.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, data]);
};
const full = (v: number) => Buffer.from([v, 0, 0, 0]);
const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
};

/** HEIC: ftyp, meta (iinf: hvc1 item 1 + Exif item 2; iloc pointing into mdat), mdat. */
export function heicWithMetadata(): Buffer {
  const exif = Buffer.concat([u32(0), Buffer.from('Exif\0\0', 'latin1'), tiff()]);
  const picture = Buffer.alloc(32, 0xab);
  const ftyp = box(
    'ftyp',
    Buffer.from('heic', 'latin1'),
    u32(0),
    Buffer.from('mif1heic', 'latin1'),
  );
  const infe = (id: number, type: string) =>
    box('infe', full(2), u16(id), u16(0), Buffer.from(type, 'latin1'), Buffer.from([0]));
  const iinf = box('iinf', full(0), u16(2), infe(1, 'hvc1'), infe(2, 'Exif'));
  const meta = (pictureAt: number, exifAt: number) =>
    box(
      'meta',
      full(0),
      box('hdlr', full(0), u32(0), Buffer.from('pict', 'latin1'), Buffer.alloc(13)),
      iinf,
      // iloc v0: offset 4, length 4, base 0; items: id, dref, extent count, offset, length
      box(
        'iloc',
        full(0),
        Buffer.from([0x44, 0x00]),
        u16(2),
        Buffer.concat([u16(1), u16(0), u16(1), u32(pictureAt), u32(picture.length)]),
        Buffer.concat([u16(2), u16(0), u16(1), u32(exifAt), u32(exif.length)]),
      ),
    );
  const metaLen = meta(0, 0).length;
  const mdatStart = ftyp.length + metaLen + 8;
  return Buffer.concat([
    ftyp,
    meta(mdatStart, mdatStart + picture.length),
    box('mdat', picture, exif),
  ]);
}

export const containsSecret = (b: Buffer) =>
  b.includes(Buffer.from(SECRET_GPS, 'latin1')) || b.includes(Buffer.from(SECRET_DEVICE, 'latin1'));
