import { Transform, type TransformCallback } from 'node:stream';
import { crc32 } from 'node:zlib';
import { AppError } from './errors.js';

/**
 * Blanks photo metadata (EXIF with GPS / device, XMP, IPTC, text comments) while an upload streams
 * through, without holding the file in memory. The output has exactly the input's length: the
 * metadata bytes are overwritten in place (zeros, the block renamed to a comment / junk block that
 * every decoder skips), so offsets inside the file stay valid.
 *
 *  - JPEG: APP1 Exif keeps only the Orientation tag (so the photo is not shown rotated); APP1 XMP,
 *    APP3..APP13, APP15 and COM are blanked. APP0 (JFIF), APP2 (ICC colour, MPF) and APP14
 *    (Adobe) are kept. Images joined after the first one (MPF, e.g. iPhone) are handled too.
 *  - PNG: eXIf, tEXt, zTXt, iTXt and tIME chunks are blanked (CRC recomputed).
 *  - WebP: EXIF and XMP chunks become JUNK chunks of zeros; the VP8X flags are cleared.
 *  - HEIC: the Exif and XMP items (found through iinf / iloc in the meta box) are zeroed.
 *
 * A file that doesn't look like its declared type is refused (422 IMAGE_INVALID): fail closed.
 */

const invalid = () =>
  AppError.businessRule(
    'IMAGE_INVALID',
    "This photo couldn't be read. Send a JPEG, PNG, WebP or HEIC photo.",
  );

/** Largest HEIC meta box we read into memory (it holds only item headers + small items). */
const MAX_META_BYTES = 4 * 1024 * 1024;

type Range = [start: number, end: number];

abstract class Walker {
  protected buf: Buffer = Buffer.alloc(0);
  /** Absolute offset of buf[0] in the input. */
  protected pos = 0;
  private outPos = 0;
  /** Absolute ranges that must come out as zeros (HEIC items). */
  protected ranges: Range[] = [];
  private out: Buffer[] = [];

  feed(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    while (this.step()) {
      /* keep going while progress is made */
    }
    const out = this.out;
    this.out = [];
    return out;
  }

  end(): Buffer[] {
    this.finish();
    const out = this.out;
    this.out = [];
    return out;
  }

  /** One unit of work; false when more input is needed. */
  protected abstract step(): boolean;
  /** At the end of input; throws when the file stopped inside a header. */
  protected abstract finish(): void;

  protected take(n: number): Buffer | null {
    if (this.buf.length < n) return null;
    const b = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    this.pos += n;
    return b;
  }

  /** Takes up to n bytes (at least 1 when any are buffered). */
  protected takeUpTo(n: number): Buffer {
    return this.take(Math.min(n, this.buf.length))!;
  }

  protected emit(b: Buffer): void {
    if (b.length === 0) return;
    const start = this.outPos;
    const end = start + b.length;
    let copy: Buffer | null = null;
    for (const [rs, re] of this.ranges) {
      if (re <= start || rs >= end) continue;
      copy ??= Buffer.from(b);
      copy.fill(0, Math.max(rs, start) - start, Math.min(re, end) - start);
    }
    this.out.push(copy ?? b);
    this.outPos = end;
  }
}

// ---------------------------------------------------------------------------------------------
// JPEG

const KEEP_APP = new Set([0xe0, 0xe2, 0xee]);

/** "Exif\0\0" + a TIFF block → the same length with only the Orientation tag (or all zeros). */
function exifOrientationOnly(payload: Buffer): Buffer {
  const out = Buffer.alloc(payload.length);
  const tiff = payload.subarray(6);
  let orientation: number | null = null;
  const le = tiff.length >= 8 && tiff[0] === 0x49 && tiff[1] === 0x49;
  const be = tiff.length >= 8 && tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (le || be) {
    const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
    const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
    const ifd = u32(4);
    if (ifd + 2 <= tiff.length) {
      const n = u16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 12 > tiff.length) break;
        if (u16(e) === 0x0112 && u16(e + 2) === 3) {
          const v = u16(e + 8);
          if (v >= 1 && v <= 8) orientation = v;
          break;
        }
      }
    }
  }
  if (orientation === null || payload.length < 32) return out; // all zeros
  out.write('Exif\0\0', 0, 'latin1');
  const t = out.subarray(6);
  if (le) {
    t.write('II', 0, 'latin1');
    t.writeUInt16LE(42, 2);
    t.writeUInt32LE(8, 4);
    t.writeUInt16LE(1, 8);
    t.writeUInt16LE(0x0112, 10);
    t.writeUInt16LE(3, 12);
    t.writeUInt32LE(1, 14);
    t.writeUInt16LE(orientation, 18);
    t.writeUInt32LE(0, 22);
  } else {
    t.write('MM', 0, 'latin1');
    t.writeUInt16BE(42, 2);
    t.writeUInt32BE(8, 4);
    t.writeUInt16BE(1, 8);
    t.writeUInt16BE(0x0112, 10);
    t.writeUInt16BE(3, 12);
    t.writeUInt32BE(1, 14);
    t.writeUInt16BE(orientation, 18);
    t.writeUInt32BE(0, 22);
  }
  return out;
}

class JpegWalker extends Walker {
  private state: 'soi' | 'marker' | 'scan' | 'after' | 'rest' = 'soi';
  private images = 0;

  protected step(): boolean {
    switch (this.state) {
      case 'soi': {
        const b = this.take(2);
        if (!b) return false;
        if (b[0] !== 0xff || b[1] !== 0xd8) throw invalid();
        this.images += 1;
        this.emit(b);
        this.state = 'marker';
        return true;
      }
      case 'marker': {
        if (this.buf.length < 2) return false;
        if (this.buf[0] !== 0xff) throw invalid();
        const m = this.buf[1]!;
        if (m === 0xff) {
          this.emit(this.take(1)!); // fill byte
          return true;
        }
        if (m === 0xd9) {
          this.emit(this.take(2)!);
          this.state = 'after';
          return true;
        }
        if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
          this.emit(this.take(2)!);
          return true;
        }
        if (this.buf.length < 4) return false;
        const len = this.buf.readUInt16BE(2);
        if (len < 2) throw invalid();
        const seg = this.take(len + 2);
        if (!seg) return false;
        this.emit(this.clean(m, Buffer.from(seg)));
        if (m === 0xda) this.state = 'scan';
        return true;
      }
      case 'scan': {
        // Entropy-coded data: copy until a real marker (0xFF not followed by 00 or RSTn).
        const b = this.buf;
        let i = 0;
        while (i < b.length) {
          if (b[i] === 0xff) {
            if (i + 1 >= b.length) break; // need the next byte
            const n = b[i + 1]!;
            if (n !== 0x00 && !(n >= 0xd0 && n <= 0xd7) && n !== 0xff) {
              this.emit(this.take(i)!);
              this.state = 'marker';
              return true;
            }
            i += 2;
            continue;
          }
          i += 1;
        }
        if (i === 0) return false;
        this.emit(this.take(i)!);
        return true;
      }
      case 'after': {
        // Another JPEG joined after this one (MPF / gain map)? Clean it too.
        if (this.buf.length < 2) return false;
        if (this.buf[0] === 0xff && this.buf[1] === 0xd8 && this.images < 16) {
          this.state = 'soi';
          return true;
        }
        this.state = 'rest';
        return true;
      }
      case 'rest': {
        if (this.buf.length === 0) return false;
        // Joined images may start later (MPF offsets): look for the next SOI + APPn.
        const at = this.buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
        if (at === -1) {
          const keep = Math.min(2, this.buf.length);
          if (this.buf.length === keep) return false;
          this.emit(this.take(this.buf.length - keep)!);
          return true;
        }
        if (at > 0) this.emit(this.take(at)!);
        if (this.images < 16) this.state = 'soi';
        else this.emit(this.takeUpTo(this.buf.length));
        return true;
      }
    }
  }

  private clean(m: number, seg: Buffer): Buffer {
    const isApp = m >= 0xe0 && m <= 0xef;
    if (!isApp && m !== 0xfe) return seg;
    if (KEEP_APP.has(m)) return seg;
    const payload = seg.subarray(4);
    if (m === 0xe1 && payload.subarray(0, 6).toString('latin1') === 'Exif\0\0') {
      exifOrientationOnly(payload).copy(seg, 4);
      return seg;
    }
    seg[1] = 0xfe; // becomes a comment of zeros
    seg.fill(0, 4);
    return seg;
  }

  protected finish(): void {
    if (this.state === 'soi' || this.state === 'marker') {
      if (this.state === 'soi' && this.images > 0 && this.buf.length === 0) return;
      throw invalid();
    }
    // Leftover scan / trailing bytes go out as they are.
    if (this.buf.length > 0) this.emit(this.take(this.buf.length)!);
  }
}

// ---------------------------------------------------------------------------------------------
// PNG

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_META = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
/** Ancillary, private, safe-to-copy: every decoder skips it. */
const PNG_BLANK = Buffer.from('blNk', 'latin1');

class PngWalker extends Walker {
  private state: 'sig' | 'head' | 'copy' | 'zero' | 'crc' | 'rest' = 'sig';
  private left = 0;
  private crc = 0;

  protected step(): boolean {
    switch (this.state) {
      case 'sig': {
        const b = this.take(8);
        if (!b) return false;
        if (!b.equals(PNG_SIG)) throw invalid();
        this.emit(b);
        this.state = 'head';
        return true;
      }
      case 'head': {
        const h = this.take(8);
        if (!h) return false;
        const len = h.readUInt32BE(0);
        const type = h.subarray(4, 8).toString('latin1');
        if (PNG_META.has(type)) {
          const out = Buffer.from(h);
          PNG_BLANK.copy(out, 4);
          this.emit(out);
          this.crc = crc32(PNG_BLANK);
          this.left = len;
          this.state = 'zero';
        } else {
          this.emit(h);
          // After IEND (its CRC and anything else) everything goes out as it is.
          this.left = len + 4;
          this.state = type === 'IEND' ? 'rest' : 'copy';
        }
        return true;
      }
      case 'copy': {
        if (this.left === 0) {
          this.state = 'head';
          return true;
        }
        if (this.buf.length === 0) return false;
        const b = this.takeUpTo(this.left);
        this.left -= b.length;
        this.emit(b);
        return true;
      }
      case 'zero': {
        if (this.left === 0) {
          this.state = 'crc';
          return true;
        }
        if (this.buf.length === 0) return false;
        const b = this.takeUpTo(this.left);
        this.left -= b.length;
        const z = Buffer.alloc(b.length);
        this.crc = crc32(z, this.crc);
        this.emit(z);
        return true;
      }
      case 'crc': {
        if (!this.take(4)) return false;
        const c = Buffer.alloc(4);
        c.writeUInt32BE(this.crc >>> 0, 0);
        this.emit(c);
        this.state = 'head';
        return true;
      }
      case 'rest': {
        if (this.buf.length === 0) return false;
        this.emit(this.takeUpTo(this.buf.length));
        return true;
      }
    }
  }

  protected finish(): void {
    if (this.state !== 'rest') throw invalid();
  }
}

// ---------------------------------------------------------------------------------------------
// WebP

class WebpWalker extends Walker {
  private state: 'riff' | 'head' | 'copy' | 'zero' | 'rest' = 'riff';
  private left = 0;
  private riffEnd = 0;

  protected step(): boolean {
    switch (this.state) {
      case 'riff': {
        const b = this.take(12);
        if (!b) return false;
        if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') {
          throw invalid();
        }
        this.riffEnd = 8 + b.readUInt32LE(4);
        this.emit(b);
        this.state = 'head';
        return true;
      }
      case 'head': {
        if (this.pos >= this.riffEnd) {
          this.state = 'rest';
          return true;
        }
        if (this.buf.length < 8) return false;
        const type = this.buf.toString('latin1', 0, 4);
        const size = this.buf.readUInt32LE(4);
        const padded = size + (size & 1);
        if (type === 'VP8X') {
          const c = this.take(8 + padded);
          if (!c) return false;
          const out = Buffer.from(c);
          if (out.length > 8) out[8] = out[8]! & ~0x0c; // no EXIF / XMP flags
          this.emit(out);
          return true;
        }
        const h = Buffer.from(this.take(8)!);
        if (type === 'EXIF' || type === 'XMP ') {
          h.write('JUNK', 0, 'latin1');
          this.emit(h);
          this.left = padded;
          this.state = 'zero';
        } else {
          this.emit(h);
          this.left = padded;
          this.state = 'copy';
        }
        return true;
      }
      case 'copy':
      case 'zero': {
        if (this.left === 0) {
          this.state = 'head';
          return true;
        }
        if (this.buf.length === 0) return false;
        const b = this.takeUpTo(this.left);
        this.left -= b.length;
        this.emit(this.state === 'zero' ? Buffer.alloc(b.length) : b);
        return true;
      }
      case 'rest': {
        if (this.buf.length === 0) return false;
        this.emit(this.takeUpTo(this.buf.length));
        return true;
      }
    }
  }

  protected finish(): void {
    if (this.state === 'riff' || (this.state !== 'rest' && this.pos < this.riffEnd))
      throw invalid();
  }
}

// ---------------------------------------------------------------------------------------------
// HEIC (ISO BMFF)

function readUInt(b: Buffer, o: number, size: number): number {
  if (size === 0) return 0;
  if (o + size > b.length) throw invalid();
  if (size === 4) return b.readUInt32BE(o);
  if (size === 8) return Number(b.readBigUInt64BE(o));
  if (size === 2) return b.readUInt16BE(o);
  throw invalid();
}

interface Box {
  type: string;
  start: number;
  headerLen: number;
  end: number;
}
function boxesIn(b: Buffer, from: number, to: number): Box[] {
  const out: Box[] = [];
  let o = from;
  while (o + 8 <= to) {
    let size = b.readUInt32BE(o);
    const type = b.toString('latin1', o + 4, o + 8);
    let headerLen = 8;
    if (size === 1) {
      if (o + 16 > to) throw invalid();
      size = Number(b.readBigUInt64BE(o + 8));
      headerLen = 16;
    } else if (size === 0) {
      size = to - o;
    }
    if (size < headerLen || o + size > to) throw invalid();
    out.push({ type, start: o, headerLen, end: o + size });
    o += size;
  }
  return out;
}
const cstring = (b: Buffer, o: number, end: number): [string, number] => {
  const z = b.indexOf(0, o);
  const stop = z === -1 || z >= end ? end : z;
  return [b.toString('latin1', o, stop), Math.min(stop + 1, end)];
};

/** Byte ranges (absolute, in the file) of the Exif and XMP items described by a meta box. */
function heicMetadataRanges(meta: Buffer, metaAbs: number): Range[] {
  const top = boxesIn(meta, 0, meta.length)[0];
  if (!top || top.type !== 'meta') throw invalid();
  const kids = boxesIn(meta, top.start + top.headerLen + 4, top.end);
  const targets = new Set<number>();
  const iinf = kids.find((k) => k.type === 'iinf');
  if (iinf) {
    const o = iinf.start + iinf.headerLen;
    const v = meta[o]!;
    const entriesAt = o + 4 + (v === 0 ? 2 : 4);
    for (const infe of boxesIn(meta, entriesAt, iinf.end)) {
      if (infe.type !== 'infe') continue;
      let p = infe.start + infe.headerLen;
      const iv = meta[p]!;
      p += 4;
      let id: number;
      let itemType = '';
      let contentType = '';
      if (iv >= 2) {
        id = iv === 2 ? meta.readUInt16BE(p) : meta.readUInt32BE(p);
        p += iv === 2 ? 2 : 4;
        p += 2; // protection index
        itemType = meta.toString('latin1', p, p + 4);
        p += 4;
        [, p] = cstring(meta, p, infe.end); // name
        if (itemType === 'mime') [contentType] = cstring(meta, p, infe.end);
      } else {
        id = meta.readUInt16BE(p);
        p += 4; // id + protection index
        [, p] = cstring(meta, p, infe.end); // name
        [contentType] = cstring(meta, p, infe.end);
      }
      if (itemType === 'Exif' || /rdf\+xml|xmp/i.test(contentType)) targets.add(id);
    }
  }
  if (targets.size === 0) return [];

  const iloc = kids.find((k) => k.type === 'iloc');
  if (!iloc) throw invalid();
  const idat = kids.find((k) => k.type === 'idat');
  let p = iloc.start + iloc.headerLen;
  const v = meta[p]!;
  p += 4;
  const offsetSize = meta[p]! >> 4;
  const lengthSize = meta[p]! & 0x0f;
  const baseSize = meta[p + 1]! >> 4;
  const indexSize = v === 1 || v === 2 ? meta[p + 1]! & 0x0f : 0;
  p += 2;
  const count = v < 2 ? meta.readUInt16BE(p) : meta.readUInt32BE(p);
  p += v < 2 ? 2 : 4;
  const ranges: Range[] = [];
  for (let k = 0; k < count; k++) {
    const id = v < 2 ? readUInt(meta, p, 2) : readUInt(meta, p, 4);
    p += v < 2 ? 2 : 4;
    let method = 0;
    if (v === 1 || v === 2) {
      method = readUInt(meta, p, 2) & 0x0f;
      p += 2;
    }
    p += 2; // data reference index
    const base = readUInt(meta, p, baseSize);
    p += baseSize;
    const extents = readUInt(meta, p, 2);
    p += 2;
    for (let e = 0; e < extents; e++) {
      p += indexSize;
      const off = readUInt(meta, p, offsetSize);
      p += offsetSize;
      const len = readUInt(meta, p, lengthSize);
      p += lengthSize;
      if (!targets.has(id)) continue;
      if (len === 0 || method === 2) throw invalid();
      if (method === 1) {
        if (!idat) throw invalid();
        const s = metaAbs + idat.start + idat.headerLen + base + off;
        ranges.push([s, s + len]);
      } else {
        ranges.push([base + off, base + off + len]);
      }
    }
    if (p > iloc.end) throw invalid();
  }
  return ranges;
}

class HeicWalker extends Walker {
  private state: 'head' | 'copy' | 'rest' = 'head';
  private left = 0;
  private first = true;

  protected step(): boolean {
    switch (this.state) {
      case 'head': {
        if (this.buf.length < 8) return false;
        let size = this.buf.readUInt32BE(0);
        const type = this.buf.toString('latin1', 4, 8);
        if (this.first && type !== 'ftyp') throw invalid();
        this.first = false;
        let headerLen = 8;
        if (size === 1) {
          if (this.buf.length < 16) return false;
          size = Number(this.buf.readBigUInt64BE(8));
          headerLen = 16;
        }
        if (size === 0) {
          if (type === 'meta') throw invalid();
          this.state = 'rest';
          return true;
        }
        if (size < headerLen) throw invalid();
        if (type === 'meta') {
          if (size > MAX_META_BYTES) throw invalid();
          const start = this.pos;
          const box = this.take(size);
          if (!box) return false;
          const found = heicMetadataRanges(box, start);
          // Item data placed before the meta box has already gone out: refuse (fail closed).
          if (found.some(([s]) => s < start)) throw invalid();
          this.ranges.push(...found);
          this.emit(box);
          return true;
        }
        this.left = size;
        this.state = 'copy';
        return true;
      }
      case 'copy': {
        if (this.left === 0) {
          this.state = 'head';
          return true;
        }
        if (this.buf.length === 0) return false;
        const b = this.takeUpTo(this.left);
        this.left -= b.length;
        this.emit(b);
        return true;
      }
      case 'rest': {
        if (this.buf.length === 0) return false;
        this.emit(this.takeUpTo(this.buf.length));
        return true;
      }
    }
  }

  protected finish(): void {
    if (this.first || this.buf.length > 0 || (this.state === 'copy' && this.left > 0)) {
      throw invalid();
    }
  }
}

// ---------------------------------------------------------------------------------------------

const WALKERS: Record<string, () => Walker> = {
  'image/jpeg': () => new JpegWalker(),
  'image/png': () => new PngWalker(),
  'image/webp': () => new WebpWalker(),
  'image/heic': () => new HeicWalker(),
};

export const canStripMetadata = (mime: string) => mime in WALKERS;

/** A Transform that blanks the metadata of an image of this MIME type (same length out). */
export function stripImageMetadata(mime: string): Transform {
  const make = WALKERS[mime];
  if (!make) throw invalid();
  const w = make();
  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      try {
        for (const b of w.feed(chunk)) this.push(b);
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
    flush(cb: TransformCallback) {
      try {
        for (const b of w.end()) this.push(b);
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
  });
}
