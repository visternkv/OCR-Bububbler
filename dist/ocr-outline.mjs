import { distanceToMarks } from "./ink-components.mjs";
import { luminance, marginColors } from "./ink-contrast.mjs";
import { clamp, rect } from "./model.mjs";
import { exteriorOfOutlines } from "./narration-ocr.mjs";

export function prepareLightOutline(image, lineHeight) {
  const { data, width, height } = image;
  if (width < 30 || height < 20) return null;
  const depth = clamp(Math.round(lineHeight * .34), 3, Math.floor(height / 5));
  const { top, bottom } = marginColors(image, depth);
  const delta = new Float32Array(width * height);
  const residual = new Float32Array(delta.length * 3);
  const histogram = new Uint32Array(256);
  let highlights = 0;
  for (let y = 0; y < height; y += 1) {
    const fraction = y / (height - 1);
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const red = top[x * 3] + (bottom[x * 3] - top[x * 3]) * fraction;
      const green = top[x * 3 + 1] + (bottom[x * 3 + 1] - top[x * 3 + 1]) * fraction;
      const blue = top[x * 3 + 2] + (bottom[x * 3 + 2] - top[x * 3 + 2]) * fraction;
      const dr = data[i * 4] - red;
      const dg = data[i * 4 + 1] - green;
      const db = data[i * 4 + 2] - blue;
      const value = luminance(dr, dg, db);
      delta[i] = value;
      if (value >= 43) {
        histogram[Math.round(value)] += 1;
        highlights += 1;
      }
      // Remove the color change explained by mixing the local background with a white outline.
      const wr = 255 - red;
      const wg = 255 - green;
      const wb = 255 - blue;
      const mix = (dr * wr + dg * wg + db * wb) / Math.max(1, wr * wr + wg * wg + wb * wb);
      residual[i * 3] = dr - mix * wr;
      residual[i * 3 + 1] = dg - mix * wg;
      residual[i * 3 + 2] = db - mix * wb;
    }
  }
  if (highlights < 50 || highlights > delta.length * .48) return null;
  let peak = 255;
  let seen = 0;
  for (; peak > 43; peak -= 1) {
    seen += histogram[peak];
    if (seen >= highlights * .10) break;
  }
  if (peak < 70) return null;
  const threshold = peak * .575;
  const rim = new Uint8Array(delta.length);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const mean = (delta[i - width - 1] + 2 * delta[i - width] + delta[i - width + 1]
        + 2 * delta[i - 1] + 4 * delta[i] + 2 * delta[i + 1]
        + delta[i + width - 1] + 2 * delta[i + width] + delta[i + width + 1]) / 16;
      rim[i] = Number(delta[i] + 1.2 * (delta[i] - mean) >= threshold);
    }
  }
  const outside = exteriorOfOutlines(rim, width, height);
  const sums = [0, 0, 0];
  let cores = 0;
  let left = width;
  let topRow = height;
  let right = -1;
  let bottomRow = -1;
  for (let i = 0; i < rim.length; i += 1) {
    if (outside[i]) continue;
    const x = i % width;
    const y = Math.floor(i / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    topRow = Math.min(topRow, y);
    bottomRow = Math.max(bottomRow, y);
    if (rim[i] || delta[i] >= threshold * .8) continue;
    for (let channel = 0; channel < 3; channel += 1) sums[channel] += residual[i * 3 + channel];
    cores += 1;
  }
  const channel = sums.reduce((best, sum, i) => Math.abs(sum) > Math.abs(sums[best]) ? i : best, 0);
  const color = Math.abs(sums[channel]) / Math.max(1, cores);
  const box = rect(left, topRow, right - left + 1, bottomRow - topRow + 1);
  if (cores < 12 || color < 2.8 || box.height < 9 || box.width < box.height * 2.2
    || left < 2 || right > width - 3 || topRow < 2 || bottomRow > height - 3) return null;
  const silhouette = outside.map(value => value ? 0 : 255);
  const nearby = distanceToMarks(silhouette, width, height, 2);
  const sign = Math.sign(sums[channel]);
  const floor = Math.max(2.5, .37 * color);
  const gain = 255 / Math.max(10, color * 2.3);
  const fill = new Uint8ClampedArray(delta.length);
  for (let i = 0; i < fill.length; i += 1) {
    if (nearby[i] <= 2) fill[i] = (residual[i * 3 + channel] * sign - floor) * gain;
  }
  return { box, fill, silhouette };
}
