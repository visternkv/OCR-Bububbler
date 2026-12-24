import { distanceToMarks } from "./ink-components.mjs";

export function luminance(red, green, blue) {
  return .299 * red + .587 * green + .114 * blue;
}

export function colorDifference(red, green, blue, background) {
  const r = red - background[0];
  const g = green - background[1];
  const b = blue - background[2];
  return Math.min(255, Math.max(Math.abs(luminance(r, g, b)), (Math.max(r, g, b) - Math.min(r, g, b)) * .58));
}

export function marginColors({ data, width, height }, depth) {
  const top = new Float32Array(width * 3);
  const bottom = new Float32Array(top.length);
  for (let y = 0; y < depth; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const upper = (y * width + x) * 4;
      const lower = ((height - y - 1) * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        top[x * 3 + channel] += data[upper + channel] / depth;
        bottom[x * 3 + channel] += data[lower + channel] / depth;
      }
    }
  }
  return { top, bottom };
}

// Thin strokes differ from the backdrop on both sides. A one-sided edge of a
// gradient or illustration should not become part of the glyph.
export function localInkContrast({ data, width, height }, radius, { minAlpha = 185, light = false } = {}) {
  const tones = new Uint8Array(width * height);
  const red = new Int16Array(tones.length);
  const blue = new Int16Array(tones.length);
  for (let i = 0; i < tones.length; i += 1) {
    const pixel = i * 4;
    tones[i] = luminance(data[pixel], data[pixel + 1], data[pixel + 2]);
    red[i] = data[pixel] - data[pixel + 1];
    blue[i] = data[pixel + 2] - data[pixel + 1];
  }
  const diagonal = Math.max(1, Math.round(radius * Math.SQRT1_2));
  const directions = [[radius, 0], [0, radius], [diagonal, diagonal], [diagonal, -diagonal]];
  const outside = (value, a, b) => Math.max(value - Math.max(a, b), Math.min(a, b) - value);
  const strength = new Uint8Array(tones.length);
  for (const [dx, dy] of directions) {
    const marginY = Math.abs(dy);
    const step = dy * width + dx;
    for (let y = marginY; y < height - marginY; y += 1) {
      const row = y * width;
      const end = row + width - dx;
      for (let i = row + dx; i < end; i += 1) {
        const a = i - step;
        const b = i + step;
        if (data[i * 4 + 3] < minAlpha || data[a * 4 + 3] < minAlpha || data[b * 4 + 3] < minAlpha) continue;
        const tone = light ? tones[i] - Math.max(tones[a], tones[b]) : outside(tones[i], tones[a], tones[b]);
        const chroma = Math.max(outside(red[i], red[a], red[b]), outside(blue[i], blue[a], blue[b]),
          outside(red[i] - blue[i], red[a] - blue[a], red[b] - blue[b]));
        const contrast = Math.max(tone, chroma * .58);
        if (contrast > strength[i]) strength[i] = Math.min(255, contrast);
      }
    }
  }
  return strength;
}

function residualBuffers({ width, height }) {
  const length = (width + 1) * (height + 1);
  return { values: new Int16Array(width * height), sums: new Int32Array(length), squares: new Float64Array(length) };
}

function localResiduals(image, radius, channel, floor, mark, varianceWeight = .85, buffers = residualBuffers(image)) {
  const { data, width, height } = image;
  const { values, sums, squares } = buffers;
  const stride = width + 1;
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    const start = y * width;
    let sum = 0;
    let square = 0;
    for (let x = 0; x < width; x += 1) {
      const index = start + x;
      const pixel = index * 4;
      const value = data[pixel + 3] < 185 ? 0
        : Math.round(channel(data[pixel], data[pixel + 1], data[pixel + 2]));
      values[index] = value;
      sum += value;
      square += value * value;
      sums[row + stride + x + 1] = sums[row + x + 1] + sum;
      squares[row + stride + x + 1] = squares[row + x + 1] + square;
    }
  }
  const leftEdge = Array.from({ length: width }, (_, x) => Math.max(0, x - radius));
  const rightEdge = Array.from({ length: width }, (_, x) => Math.min(width, x + radius + 1));
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height, y + radius + 1);
    const upper = top * stride;
    const lower = bottom * stride;
    const span = bottom - top;
    const start = y * width;
    for (let x = 0; x < width; x += 1) {
      const index = start + x;
      if (data[index * 4 + 3] < 185) continue;
      const left = leftEdge[x];
      const right = rightEdge[x];
      const count = (right - left) * span;
      const average = (sums[lower + right] - sums[lower + left] - sums[upper + right] + sums[upper + left]) / count;
      const diff = values[index] - average;
      if (Math.abs(diff) < floor) continue;
      const variance = (squares[lower + right] - squares[lower + left]
        - squares[upper + right] + squares[upper + left]) / count - average * average;
      // The same contrast is less significant in a textured neighborhood.
      if (diff * diff >= variance * varianceWeight) mark(index, diff, average, values, variance);
    }
  }
}

export function adaptiveTones(image, radius, { includeLocalDark = false } = {}) {
  const dark = new Uint8Array(image.width * image.height);
  const light = new Uint8Array(dark.length);
  if (includeLocalDark) return { dark, light, localDark: localDarkInk(image, radius, { dark, light }) };
  localResiduals(image, radius, luminance, 11, (i, diff) => {
    if (diff < 0) dark[i] = 1;
    else light[i] = 1;
  });
  return { dark, light };
}

export function localDarkInk(image, radius, adaptive = null) {
  const { width, height } = image;
  const mask = new Uint8Array(width * height);
  const weak = new Uint8Array(mask.length);
  const reach = Math.max(2, Math.round(radius * .66));
  localResiduals(image, radius, luminance, 2.5, (i, diff, background, tones, variance) => {
    // Reuse the luminance statistics when the page scan needs all three masks.
    if (adaptive && Math.abs(diff) >= 11 && diff * diff >= variance * .85) {
      const mask = diff < 0 ? adaptive.dark : adaptive.light;
      mask[i] = 1;
    }
    const contrast = -diff;
    if (contrast < Math.min(10, 2.1 + background * .034)) return;
    if (background >= 115) {
      // On a light surface, keep the black lettering apart from darker colors in the art.
      mask[i] = Number(tones[i] <= Math.min(66, background * .34));
      return;
    }
    // A weak dark stroke has brighter surroundings on opposite sides. A
    // smooth shadow edge usually only meets the contrast test on one side.
    const brighter = tones[i] + Math.max(2, Math.min(9, contrast * .55));
    const x = i % width;
    const y = Math.floor(i / width);
    const across = x >= reach && x + reach < width;
    const down = y >= reach && y + reach < height;
    const row = reach * width;
    const flanked = step => tones[i - step] >= brighter && tones[i + step] >= brighter;
    mask[i] = Number(across && flanked(reach) || down && flanked(row)
      || across && down && (flanked(row + reach) || flanked(row - reach)));
    weak[i] = 1 - mask[i];
  }, .42);
  if (weak.some(Boolean)) {
    const radiusOfStroke = Math.max(1, Math.min(3, Math.round(radius * .18)));
    const nearby = distanceToMarks(mask, width, height, radiusOfStroke);
    for (let i = 0; i < mask.length; i += 1) {
      if (weak[i] && nearby[i] <= radiusOfStroke) mask[i] = 1;
    }
  }
  return mask;
}

export function adaptiveColor(image, radius) {
  const { data, width, height } = image;
  const stride = width + 1;
  const length = stride * (height + 1);
  const redSums = new Int32Array(length);
  const blueSums = new Int32Array(length);
  const energySums = new Float64Array(length);
  const mask = new Uint8Array(width * height);
  const chromaEnergy = (red, blue) => red * red + blue * blue - red * blue;
  for (let y = 0; y < height; y += 1) {
    let redRow = 0;
    let blueRow = 0;
    let energyRow = 0;
    const row = y * stride;
    for (let x = 0; x < width; x += 1) {
      const pixel = (y * width + x) * 4;
      if (data[pixel + 3] >= 185) {
        const red = data[pixel] - data[pixel + 1];
        const blue = data[pixel + 2] - data[pixel + 1];
        redRow += red;
        blueRow += blue;
        energyRow += chromaEnergy(red, blue);
      }
      redSums[row + stride + x + 1] = redSums[row + x + 1] + redRow;
      blueSums[row + stride + x + 1] = blueSums[row + x + 1] + blueRow;
      energySums[row + stride + x + 1] = energySums[row + x + 1] + energyRow;
    }
  }

  const leftEdges = Int32Array.from({ length: width }, (_, x) => Math.max(0, x - radius));
  const rightEdges = Int32Array.from({ length: width }, (_, x) => Math.min(width, x + radius + 1));
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height, y + radius + 1);
    const upper = top * stride;
    const lower = bottom * stride;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const pixel = i * 4;
      if (data[pixel + 3] < 185) continue;
      const left = leftEdges[x];
      const right = rightEdges[x];
      const count = (right - left) * (bottom - top);
      const averageRed = (redSums[lower + right] - redSums[lower + left]
        - redSums[upper + right] + redSums[upper + left]) / count;
      const averageBlue = (blueSums[lower + right] - blueSums[lower + left]
        - blueSums[upper + right] + blueSums[upper + left]) / count;
      const red = data[pixel] - data[pixel + 1] - averageRed;
      const blue = data[pixel + 2] - data[pixel + 1] - averageBlue;
      const change = chromaEnergy(red, blue);
      // Pool both opponent-color axes so similarly bright lettering can stand
      // out even when neither hue difference is strong enough by itself.
      if (change < 17 ** 2) continue;
      const variance = (energySums[lower + right] - energySums[lower + left]
        - energySums[upper + right] + energySums[upper + left]) / count - chromaEnergy(averageRed, averageBlue);
      mask[i] = Number(change >= variance * .85);
    }
  }
  return mask;
}

const FLAT_INK_OPACITY = 210;

// A grainy shadow can share the lettering's hue. Count runs of similar RGB colors
// to prefer the more uniform fill of the letters.
export function flatColorPalette({ data, width, height }) {
  const pixels = new Uint16Array(width * height);
  const bins = new Uint32Array(32768);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const at = i * 4;
      if (data[at + 3] < FLAT_INK_OPACITY) continue;
      const red = data[at];
      const green = data[at + 1];
      const blue = data[at + 2];
      const high = Math.max(red, green, blue);
      const chroma = high - Math.min(red, green, blue);
      if (chroma < Math.max(39, high * .33)) continue;
      const bin = (red >> 3) * 1024 + (green >> 3) * 32 + (blue >> 3);
      const key = bin + 1;
      pixels[i] = key;
      const horizontal = x >= 2 && pixels[i - 1] === key && pixels[i - 2] === key;
      const vertical = y >= 2 && pixels[i - width] === key && pixels[i - width * 2] === key;
      if (horizontal || vertical) bins[bin] += 1;
    }
  }
  const peaks = [];
  const minimum = Math.max(22, Math.round(pixels.length * .000025));
  for (let i = 0; i < bins.length; i += 1) {
    // Skip flat fills covering much of the tile.
    if (bins[i] >= minimum && bins[i] < pixels.length * .34) peaks.push(i);
  }
  const fills = [];
  for (const bin of peaks.sort((a, b) => bins[b] - bins[a])) {
    const color = [(bin >> 10) * 8 + 4, ((bin >> 5) & 31) * 8 + 4, (bin & 31) * 8 + 4];
    if (fills.some(fill => colorDifference(...color, fill) <= 14)) continue;
    fills.push(color);
    if (fills.length === 4) break;
  }
  return fills;
}

export function flatColorInk({ data, width, height }, [red, green, blue], tolerance = 13) {
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i += 1) {
    const at = i * 4;
    if (data[at + 3] < FLAT_INK_OPACITY) continue;
    const distance = Math.max(Math.abs(data[at] - red), Math.abs(data[at + 1] - green), Math.abs(data[at + 2] - blue));
    mask[i] = Number(distance <= tolerance);
  }
  return mask;
}
