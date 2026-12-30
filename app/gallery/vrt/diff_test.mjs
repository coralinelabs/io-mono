import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { PNG } from "pngjs";
import { comparePng } from "./diff.mjs";

const white = 0xffffffff, black = 0x000000ff, magenta = 0xff00ffff;

function screenshot(width, height, pixel = () => black, options) {
  const data = Buffer.alloc(4 * width * height);
  for (let i = 0; i < width * height; i++) data.writeUInt32BE(pixel(i % width, Math.floor(i / width)), i * 4);
  return PNG.sync.write({ width, height, data }, options);
}

test("identical pixels across different PNG encodings report 0.00% and a stable heatmap", () => {
  const draw = (x, y) => x === y ? magenta : white;
  const a = screenshot(8, 8, draw, { filterType: 0 });
  const b = screenshot(8, 8, draw, { filterType: 4 });
  assert.notDeepEqual(a, b);
  const { png, stats } = comparePng(a, b);
  assert.deepEqual(stats, {
    width: 8,
    height: 8,
    changed: 0,
    total: 64,
    percent: 0,
    regions: [],
    meanDelta: 0,
    maxDelta: 0,
  });
  assert.equal(stats.percent.toFixed(2), "0.00");
  assert.deepEqual(comparePng(a, a).png, png);
  assert.notEqual(PNG.sync.read(png).data.readUInt32BE(0), magenta);
});

test("a two-pixel shift highlights exactly the departing and arriving edges", () => {
  const box = (left) => screenshot(10, 8, (x, y) => x >= left && x < left + 5 && y >= 2 && y < 6 ? white : black);
  const { png, stats } = comparePng(box(1), box(3));
  assert.deepEqual(stats, {
    width: 10,
    height: 8,
    changed: 16,
    total: 80,
    percent: 20,
    regions: [
      { x: 1, y: 2, width: 2, height: 4, pixels: 8 },
      { x: 6, y: 2, width: 2, height: 4, pixels: 8 },
    ],
    meanDelta: .2,
    maxDelta: 1,
  });
  const { data } = PNG.sync.read(png);
  for (let i = 0; i < 80; i++) {
    const edge = i >= 20 && i < 60 && [1, 2, 6, 7].includes(i % 10);
    assert.equal(data.readUInt32BE(4 * i) === magenta, edge);
  }
});

test("one-level changes in each RGBA channel count, including RGB behind zero alpha", () => {
  const changes = [0x01000000, 0x00010000, 0x00000100, 0x00000001];
  const a = screenshot(5, 1, () => 0);
  const b = screenshot(5, 1, (x) => changes[x] ?? 0);
  const { stats } = comparePng(a, b);
  assert.equal(stats.changed, 4);
  assert.equal(stats.percent, 80);
  assert(stats.maxDelta > 0 && stats.maxDelta < .01);
  assert.equal(stats.meanDelta, stats.maxDelta / 5);
});

test("perceptual delta uses linearized sRGB and both black and white mattes", () => {
  const change = (a, b) => comparePng(screenshot(1, 1, () => a), screenshot(1, 1, () => b)).stats.maxDelta;
  assert.equal(change(black, 0xff0000ff), .2126);
  assert.equal(change(black, 0x00ff00ff), .7152);
  assert.equal(change(black, 0x0000ffff), .0722);
  assert(Math.abs(change(black, 0x808080ff) - .2158605) < 1e-7);
  assert.equal(change(white, 0xffffff00), 1);
  assert.equal(change(black, 0), 1);
  assert.equal(change(0, 0xffffff00), 0);
});

test("diagonals connect without wrapping from the last column to the next row", () => {
  const a = screenshot(5, 4);
  const b = screenshot(5, 4, (x, y) => x + y === 4 || x === 0 && y === 1 ? white : black);
  assert.deepEqual(comparePng(a, b).stats.regions, [
    { x: 1, y: 0, width: 4, height: 4, pixels: 4 },
    { x: 0, y: 1, width: 1, height: 1, pixels: 1 },
  ]);
});

test("resizing compares aligned rows, including newly present transparent pixels", () => {
  const draw = (x, y) => x === y ? white : 0;
  const a = screenshot(4, 2, draw), b = screenshot(2, 3, draw);
  const { stats, png } = comparePng(a, b);
  assert.deepEqual(stats, {
    width: 4,
    height: 3,
    total: 12,
    changed: 6,
    percent: 50,
    regions: [{ x: 0, y: 0, width: 4, height: 3, pixels: 6 }],
    meanDelta: 0,
    maxDelta: 0,
  });
  assert.deepEqual(comparePng(b, a).stats, stats);
  const { data, width, height } = PNG.sync.read(png);
  assert.equal(width, 4);
  assert.equal(height, 3);
  assert.equal(data.readUInt32BE(4 * 11), 0);
  assert.equal(data.readUInt32BE(4 * 8), magenta);
});

test("a full-frame color shift is one region without exhausting the call stack", () => {
  const a = screenshot(512, 256), b = screenshot(512, 256, () => white);
  const { stats } = comparePng(a, b);
  assert.equal(stats.percent, 100);
  assert.equal(stats.meanDelta, 1);
  assert.deepEqual(stats.regions, [{ x: 0, y: 0, width: 512, height: 256, pixels: 512 * 256 }]);
});
