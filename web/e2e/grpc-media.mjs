// Pure-Node PNG pixel decoder, ITU-R BT.601 bright ratio calculator, and GIF89a LZW encoder (#63).
// Strictly testonly tooling; never imported or executed by production builds.
import { inflateSync } from "node:zlib";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_CLEAR_CODE = 256;
const GIF_EOI_CODE = 257;
const GIF_MAX_CODE = 4096;

export function pngFilter4Predictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterByte(filterType, raw, prevByte, left, upLeft) {
  if (filterType === 0) return raw;
  if (filterType === 1) return (raw + left) & 0xff;
  if (filterType === 2) return (raw + prevByte) & 0xff;
  if (filterType === 3) return (raw + ((left + prevByte) >> 1)) & 0xff;
  if (filterType === 4) return (raw + pngFilter4Predictor(left, prevByte, upLeft)) & 0xff;
  throw new Error(`grpc-media: unsupported PNG filter type ${filterType}`);
}

function extractPngChunks(buf) {
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error("grpc-media: buffer is not a PNG");
  }
  let ihdr = null;
  const idatParts = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const payload = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") ihdr = payload;
    if (type === "IDAT") idatParts.push(payload);
    if (type === "IEND") break;
  }
  if (!ihdr || idatParts.length === 0) {
    throw new Error("grpc-media: PNG missing IHDR or IDAT");
  }
  return { ihdr, idat: Buffer.concat(idatParts) };
}

function copyScanlineRgb(curr, rgb, y, width, bpp) {
  const dstBase = y * width * 3;
  for (let x = 0; x < width; x += 1) {
    const src = x * bpp;
    const dst = dstBase + x * 3;
    rgb[dst] = curr[src];
    rgb[dst + 1] = curr[src + 1];
    rgb[dst + 2] = curr[src + 2];
  }
}

export function decodePngRgb(pngBuffer) {
  const { ihdr, idat } = extractPngChunks(pngBuffer);
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr[8];
  const colorType = ihdr[9];
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`grpc-media: unsupported PNG format depth=${bitDepth} color=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(idat);
  const rgb = new Uint8Array(width * height * 3);
  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = raw[rowStart];
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? curr[x - bpp] : 0;
      const upLeft = x >= bpp ? prev[x - bpp] : 0;
      curr[x] = unfilterByte(filterType, raw[rowStart + 1 + x], prev[x], left, upLeft);
    }
    copyScanlineRgb(curr, rgb, y, width, bpp);
    prev.set(curr);
  }
  return { width, height, rgb };
}

function meanFrameDelta(a, b) {
  const len = Math.min(a.rgb.length, b.rgb.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += Math.abs(a.rgb[i] - b.rgb[i]);
  }
  return sum / (len * 255);
}

export function computeFrameMetrics(decodedFrames) {
  if (decodedFrames.length === 0) {
    throw new Error("grpc-media: cannot compute brightRatio on empty frames");
  }
  let brightPixels = 0;
  let totalPixels = 0;
  for (const frame of decodedFrames) {
    for (let i = 0; i < frame.rgb.length; i += 3) {
      const lum = 299 * frame.rgb[i] + 587 * frame.rgb[i + 1] + 114 * frame.rgb[i + 2];
      if (lum >= 160000) {
        brightPixels += 1;
      }
      totalPixels += 1;
    }
  }
  const sampleDifferences = [];
  const step = Math.max(1, Math.floor((decodedFrames.length - 1) / 4));
  for (let i = step; i < decodedFrames.length; i += step) {
    sampleDifferences.push(meanFrameDelta(decodedFrames[i - step], decodedFrames[i]));
  }
  return {
    frames: decodedFrames.length,
    brightRatio: (brightPixels / totalPixels).toFixed(4),
    brightRatioValue: brightPixels / totalPixels,
    sampleDifferences,
  };
}

function buildGifPalette() {
  const table = Buffer.alloc(256 * 3);
  for (let r = 0; r < 6; r += 1) {
    for (let g = 0; g < 6; g += 1) {
      for (let b = 0; b < 6; b += 1) {
        const idx = (r * 36 + g * 6 + b) * 3;
        table[idx] = Math.round((r * 255) / 5);
        table[idx + 1] = Math.round((g * 255) / 5);
        table[idx + 2] = Math.round((b * 255) / 5);
      }
    }
  }
  for (let k = 0; k < 40; k += 1) {
    const v = Math.round((k * 255) / 39);
    const idx = (216 + k) * 3;
    table[idx] = v;
    table[idx + 1] = v;
    table[idx + 2] = v;
  }
  return table;
}

function sampleFrameIndices(frame, outWidth, outHeight) {
  const indices = new Uint8Array(outWidth * outHeight);
  for (let y = 0; y < outHeight; y += 1) {
    const sy = Math.min(frame.height - 1, Math.floor((y * frame.height) / outHeight));
    for (let x = 0; x < outWidth; x += 1) {
      const sx = Math.min(frame.width - 1, Math.floor((x * frame.width) / outWidth));
      const src = (sy * frame.width + sx) * 3;
      const ri = Math.round((frame.rgb[src] * 5) / 255);
      const gi = Math.round((frame.rgb[src + 1] * 5) / 255);
      const bi = Math.round((frame.rgb[src + 2] * 5) / 255);
      indices[y * outWidth + x] = ri * 36 + gi * 6 + bi;
    }
  }
  return indices;
}

class GifBitStream {
  constructor() {
    this.blocks = [];
    this.current = Buffer.alloc(255);
    this.len = 0;
    this.acc = 0;
    this.bits = 0;
  }

  pushByte(b) {
    this.current[this.len] = b;
    this.len += 1;
    if (this.len === 255) {
      this.blocks.push(Buffer.from([255]), Buffer.from(this.current));
      this.len = 0;
    }
  }

  write(code, width) {
    this.acc |= code << this.bits;
    this.bits += width;
    while (this.bits >= 8) {
      this.pushByte(this.acc & 0xff);
      this.acc >>= 8;
      this.bits -= 8;
    }
  }

  finish() {
    if (this.bits > 0) {
      this.pushByte(this.acc & 0xff);
    }
    if (this.len > 0) {
      this.blocks.push(Buffer.from([this.len]), this.current.subarray(0, this.len));
    }
    this.blocks.push(Buffer.from([0x00]));
    return Buffer.concat(this.blocks);
  }
}

function lzwEncodeIndices(indices) {
  const writer = new GifBitStream();
  let codeSize = 9;
  let nextCode = 258;
  let dict = new Map();
  writer.write(GIF_CLEAR_CODE, codeSize);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i += 1) {
    const ch = indices[i];
    const key = (prefix << 8) | ch;
    const hit = dict.get(key);
    if (hit !== undefined) {
      prefix = hit;
      continue;
    }
    writer.write(prefix, codeSize);
    if (nextCode < GIF_MAX_CODE) {
      dict.set(key, nextCode);
      if (nextCode === 1 << codeSize && codeSize < 12) {
        codeSize += 1;
      }
      nextCode += 1;
    } else {
      writer.write(GIF_CLEAR_CODE, codeSize);
      dict = new Map();
      nextCode = 258;
      codeSize = 9;
    }
    prefix = ch;
  }
  writer.write(prefix, codeSize);
  writer.write(GIF_EOI_CODE, codeSize);
  return writer.finish();
}

function u16le(value) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value, 0);
  return b;
}

export function encodeAnimatedGif(decodedFrames, maxWidth = 480, delayCs = 12) {
  const first = decodedFrames[0];
  const outWidth = Math.min(first.width, maxWidth);
  const outHeight = Math.max(1, Math.round((first.height * outWidth) / first.width));
  const chunks = [
    Buffer.from("GIF89a", "ascii"),
    u16le(outWidth),
    u16le(outHeight),
    Buffer.from([0xf7, 0x00, 0x00]),
    buildGifPalette(),
    Buffer.from([
      0x21,
      0xff,
      0x0b,
      ...Buffer.from("NETSCAPE2.0", "ascii"),
      0x03,
      0x01,
      0x00,
      0x00,
      0x00,
    ]),
  ];
  for (const frame of decodedFrames) {
    const indices = sampleFrameIndices(frame, outWidth, outHeight);
    chunks.push(
      Buffer.from([0x21, 0xf9, 0x04, 0x00]),
      u16le(delayCs),
      Buffer.from([0x00, 0x00, 0x2c]),
      u16le(0),
      u16le(0),
      u16le(outWidth),
      u16le(outHeight),
      Buffer.from([0x00, 0x08]),
      lzwEncodeIndices(indices),
    );
  }
  chunks.push(Buffer.from([0x3b]));
  return Buffer.concat(chunks);
}
