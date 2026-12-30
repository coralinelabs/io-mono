import { Buffer } from "node:buffer";
import { PNG } from "pngjs";

function linear(s) {
  return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
}

const channel = Float64Array.from({ length: 256 }, (_, value) => linear(value / 255));

// WCAG relative luminance after compositing in sRGB. A missing pixel is transparent.
function luminance(data, i, matte) {
  if (i < 0) return matte;
  const alpha = data[i + 3] / 255;
  if (alpha === 1) {
    return .2126 * channel[data[i]] + .7152 * channel[data[i + 1]] + .0722 * channel[data[i + 2]];
  }
  const background = matte * (1 - alpha);
  return .2126 * linear(data[i] / 255 * alpha + background) +
    .7152 * linear(data[i + 1] / 255 * alpha + background) +
    .0722 * linear(data[i + 2] / 255 * alpha + background);
}

// Comparing on both black and white detects opacity changes even in pure black or white ink.
function delta(a, i, b, j) {
  const dark = Math.abs(luminance(a, i, 0) - luminance(b, j, 0));
  if (i >= 0 && j >= 0 && a[i + 3] === 255 && b[j + 3] === 255) return dark;
  return Math.max(dark, Math.abs(luminance(a, i, 1) - luminance(b, j, 1)));
}

// Flood-fill 8-connected components in reading order, without recursing into large regions.
function regionsOf(mask, width, height, changed) {
  if (!changed) return [];
  const queue = new Uint32Array(changed);
  const regions = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start]) continue;
    const top = Math.floor(start / width);
    let left = start % width, right = left, bottom = top;
    mask[start] = 0;
    queue[0] = start;
    let pixels = 1;
    for (let head = 0; head < pixels; head++) {
      const p = queue[head], x = p % width, y = Math.floor(p / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
        for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
          const neighbor = row * width + col;
          if (!mask[neighbor]) continue;
          mask[neighbor] = 0;
          queue[pixels++] = neighbor;
        }
      }
    }
    regions.push({ x: left, y: top, width: right - left + 1, height: bottom - top + 1, pixels });
  }
  return regions;
}

// Compare decoded 8-bit RGBA, including hidden RGB in fully transparent pixels.
// Screenshots align at the top left. Percent and mean delta use the full output canvas.
export function comparePng(beforeBuffer, afterBuffer) {
  const before = PNG.sync.read(beforeBuffer), after = PNG.sync.read(afterBuffer);
  const width = Math.max(before.width, after.width), height = Math.max(before.height, after.height);
  const total = width * height;
  const a = before.data, b = after.data;
  const data = Buffer.alloc(total * 4);
  const mask = new Uint8Array(total);
  let changed = 0, sum = 0, maxDelta = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x, out = 4 * pixel;
      const i = y < before.height && x < before.width ? 4 * (y * before.width + x) : -1;
      const j = y < after.height && x < after.width ? 4 * (y * after.width + x) : -1;
      if (i < 0 && j < 0) continue;
      if (i >= 0 && j >= 0 && a.readUInt32BE(i) === b.readUInt32BE(j)) {
        // Dim the context to keep changed pixels distinct, even against a magenta source.
        const gray = Math.round((.2126 * a[i] + .7152 * a[i + 1] + .0722 * a[i + 2]) * .6);
        data[out] = data[out + 1] = data[out + 2] = gray;
        data[out + 3] = a[i + 3];
        continue;
      }
      mask[pixel] = 1;
      changed++;
      data.writeUInt32BE(0xff00ffff, out);
      const d = delta(a, i, b, j);
      sum += d;
      maxDelta = Math.max(maxDelta, d);
    }
  }
  const regions = regionsOf(mask, width, height, changed);
  return {
    png: PNG.sync.write({ width, height, data }, { filterType: 0, deflateLevel: 3, deflateStrategy: 0 }),
    stats: { width, height, changed, total, percent: changed * 100 / total, regions, meanDelta: sum / total, maxDelta },
  };
}
