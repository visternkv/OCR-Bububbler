import { clamp } from "./model.mjs";

// Estimate a local writing line from the upper and lower edges together.
// Moving whole columns by a smoothed offset leaves disconnected jamo and
// dots attached to their syllable. Ignore isolated dots and blank margins.
export function baselineOffsets({ data, width, height }) {
  const top = new Int32Array(width).fill(height);
  const bottom = new Int32Array(width).fill(-1);
  let first = height, last = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4] > 155) continue;
      if (y < top[x]) top[x] = y;
      bottom[x] = y;
      first = Math.min(first, y);
      last = Math.max(last, y);
    }
  }
  const span = last - first + 1;
  if (span < 12 || width < span * 2.65 || width > 1800) return null;
  const radius = Math.max(3, Math.round(span * .23));
  const centers = new Float32Array(width);
  const middle = (first + last) / 2;
  let above = 0, below = 0, valid = 0;
  for (let x = 0; x < width; x++) {
    let lo = height, hi = -1;
    for (let i = Math.max(0, x - radius); i <= Math.min(width - 1, x + radius); i++) {
      lo = Math.min(lo, top[i]);
      hi = Math.max(hi, bottom[i]);
    }
    if (hi - lo < span * .31) continue;
    const offset = centers[x] = (lo + hi) / 2 - middle;
    if (offset > span * .065) below++;
    if (offset < -span * .065) above++;
    valid++;
  }
  if (valid < width * .45 || Math.min(above, below) < valid * .09) return null;
  const shifts = new Float32Array(width);
  let sum = 0;
  for (let x = -radius; x < width; x++) {
    if (x + radius < width) sum += centers[x + radius];
    if (x < 0) continue;
    if (x > radius) sum -= centers[x - radius - 1];
    const count = Math.min(width - 1, x + radius) - Math.max(0, x - radius) + 1;
    shifts[x] = clamp(sum / count, -span * .25, span * .25);
  }
  return shifts;
}

export function levelLettering(image, offsets) {
  const { width, height, data } = image;
  const source = data.slice();
  for (let x = 0; x < width; x++) {
    const offset = Math.floor(offsets[x]);
    const fraction = offsets[x] - offset;
    for (let y = 0; y < height; y++) {
      const row = y + offset;
      const p = (row * width + x) * 4;
      const target = (y * width + x) * 4;
      const a = row < 0 || row >= height ? 255 : source[p];
      const b = row < -1 || row >= height - 1 ? 255 : source[p + width * 4];
      data[target] = data[target + 1] = data[target + 2] = a * (1 - fraction) + b * fraction;
    }
  }
}

