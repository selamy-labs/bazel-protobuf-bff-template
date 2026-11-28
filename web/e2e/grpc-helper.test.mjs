// Unit controls for PNG pixel decoding, ITU-R BT.601 bright ratio, and pure-JS GIF89a encoding (#63).
import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";

import {
  computeFrameMetrics,
  decodePngRgb,
  encodeAnimatedGif,
  pngFilter4Predictor,
} from "./grpc-media.mjs";

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(tag, payload) {
  const header = Buffer.from(tag, "ascii");
  const body = Buffer.concat([header, payload]);
  const out = Buffer.alloc(12 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + payload.length);
  return out;
}

function makeSolidPng(width, height, rgba, filterType = 0) {
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * rowLen;
    raw[off] = filterType;
    for (let x = 0; x < width; x += 1) {
      const px = off + 1 + x * 4;
      const value = filterType === 1 && x > 0 ? [0, 0, 0, 0] : rgba;
      raw[px] = value[0];
      raw[px + 1] = value[1];
      raw[px + 2] = value[2];
      raw[px + 3] = value[3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", deflateSync(raw)),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("PNG decoder unfilters Sub filter and preserves RGB channels", () => {
  const png = makeSolidPng(4, 3, [240, 245, 250, 255], 1);
  const decoded = decodePngRgb(png);
  assert.equal(decoded.width, 4);
  assert.equal(decoded.height, 3);
  assert.deepEqual([...decoded.rgb.subarray(0, 6)], [240, 245, 250, 240, 245, 250]);
});

test("computeFrameMetrics distinguishes bright vs dark frames cleanly", () => {
  const bright = decodePngRgb(makeSolidPng(8, 8, [255, 255, 255, 255]));
  const dark = decodePngRgb(makeSolidPng(8, 8, [0, 0, 0, 255]));
  assert.equal(computeFrameMetrics([bright]).brightRatio, "1.0000");
  assert.equal(computeFrameMetrics([dark]).brightRatio, "0.0000");
  const mixed = computeFrameMetrics([bright, dark]);
  assert.equal(mixed.brightRatio, "0.5000");
  assert.equal(mixed.frames, 2);
  assert.equal(mixed.sampleDifferences.length, 1);
  assert.equal(mixed.sampleDifferences[0], 1);
});

test("encodeAnimatedGif produces valid multi-frame GIF89a with NETSCAPE loop", () => {
  const frameA = decodePngRgb(makeSolidPng(16, 12, [255, 255, 255, 255]));
  const frameB = decodePngRgb(makeSolidPng(16, 12, [0, 128, 255, 255]));
  const gif = encodeAnimatedGif([frameA, frameB], 16, 10);
  assert.equal(gif.subarray(0, 6).toString("ascii"), "GIF89a");
  assert.ok(gif.includes(Buffer.from("NETSCAPE2.0", "ascii")));
  assert.equal(gif[gif.length - 1], 0x3b);
});

test("pngFilter4Predictor selects nearest neighbor predictor", () => {
  assert.equal(pngFilter4Predictor(10, 20, 10), 20);
  assert.equal(pngFilter4Predictor(12, 10, 10), 12);
});
