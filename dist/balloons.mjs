import { distanceToMarks, inkComponents } from "./ink-components.mjs";
import { colorDifference, localDarkInk, localInkContrast, luminance } from "./ink-contrast.mjs";
import { overlapRatio, rect } from "./model.mjs";

export { luminance };
export const TRANSLUCENT_BALLOON_ALPHA = 45;
export const lightInkContrast = background => Math.max(23, (255 - background) * .18, 112 - background);
const maxDarkFill = 152;
const averageDarkFill = 124;

const area = box => box.width * box.height;
const centerX = box => box.x + box.width / 2;
const centerY = box => box.y + box.height / 2;

function sampleColor(data, index) {
  const i = index * 4;
  return [data[i], data[i + 1], data[i + 2]];
}

function expandComponent(image, seed, queue, visited, darkBackground) {
  const { width, data } = image;
  const color = sampleColor(data, seed);
  const [red, green, blue] = color;
  const minAlpha = darkBackground ? TRANSLUCENT_BALLOON_ALPHA : 215;
  let lowX = width;
  let highX = 0;
  let first = seed;
  let last = seed;
  const bottomRow = visited.length - width;
  let end = 1;
  queue[0] = seed;
  visited[seed] = 1;

  function visit(index) {
    const offset = index * 4;
    if (visited[index] || data[offset + 3] < minAlpha) return;
    if (darkBackground ? luminance(data[offset], data[offset + 1], data[offset + 2]) > maxDarkFill
      : Math.abs(data[offset] - red) + Math.abs(data[offset + 1] - green) + Math.abs(data[offset + 2] - blue) > 47) return;
    visited[index] = 1;
    queue[end++] = index;
  }

  for (let cursor = 0; cursor < end; cursor += 1) {
    const index = queue[cursor];
    const x = index % width;
    lowX = Math.min(lowX, x);
    highX = Math.max(highX, x);
    first = Math.min(first, index);
    last = Math.max(last, index);
    if (x > 0) visit(index - 1);
    if (x + 1 < width) visit(index + 1);
    if (index >= width) visit(index - width);
    if (index < bottomRow) visit(index + width);
  }

  const lowY = Math.floor(first / width);
  const highY = Math.floor(last / width);
  return { box: rect(lowX, lowY, highX - lowX + 1, highY - lowY + 1), color, size: end };
}

function translucentFillAlpha(data, queue, size) {
  let sum = 0;
  const samples = Math.ceil(size / 16);
  for (let i = 0; i < size; i += 16) sum += data[queue[i] * 4 + 3];
  const average = Math.round(sum / samples);
  return average < 252 ? average : 0;
}

function describeComponent(component, queue, image) {
  const { box, size } = component;
  const { width: imageWidth, data } = image;
  const left = new Int16Array(box.height).fill(imageWidth);
  const right = new Int16Array(box.height).fill(-1);
  const mask = new Uint8Array(area(box));
  const color = [0, 0, 0];
  for (let i = 0; i < size; i += 1) {
    const index = queue[i];
    const x = index % imageWidth;
    const row = Math.floor(index / imageWidth) - box.y;
    left[row] = Math.min(left[row], x);
    right[row] = Math.max(right[row], x);
    mask[row * box.width + x - box.x] = 1;
    for (let channel = 0; channel < 3; channel += 1) color[channel] += data[index * 4 + channel];
  }
  component.color = color.map(channel => Math.round(channel / size));

  // Color holes enclosed by the fill are potential letters. The outline and tail
  // surface connect to the outside and should not be sent to the recognizer.
  let end = 0;
  function visitOutside(index) {
    if (mask[index]) return;
    mask[index] = 2;
    queue[end++] = index;
  }
  for (let x = 0; x < box.width; x += 1) {
    visitOutside(x);
    visitOutside((box.height - 1) * box.width + x);
  }
  for (let y = 1; y < box.height - 1; y += 1) {
    visitOutside(y * box.width);
    visitOutside(y * box.width + box.width - 1);
  }
  for (let cursor = 0; cursor < end; cursor += 1) {
    const index = queue[cursor];
    const x = index % box.width;
    if (x > 0) visitOutside(index - 1);
    if (x + 1 < box.width) visitOutside(index + 1);
    if (index >= box.width) visitOutside(index - box.width);
    if (index + box.width < mask.length) visitOutside(index + box.width);
  }
  return { left, right, mask };
}

function traceInk(image, component, rows, faintMask = null) {
  const { data, width } = image;
  const { box, color, lightInk } = component;
  const background = luminance(...color);
  const threshold = lightInk ? lightInkContrast(background) : 20;
  const minAlpha = lightInk ? TRANSLUCENT_BALLOON_ALPHA : 185;
  const inset = Math.max(2, Math.ceil(Math.min(box.width, box.height) * .048));
  const minSpan = box.width * .25;
  let px = 0;
  let contrast = 0;
  let chromatic = 0;
  let minX = width;
  let minY = image.height;
  let maxX = -1;
  let maxY = -1;
  const inkRows = new Uint16Array(box.height);
  const inkColumns = new Uint16Array(box.width);
  const inkLeft = new Int16Array(box.height).fill(width);
  const inkRight = new Int16Array(box.height).fill(-1);

  for (let row = inset; row < box.height - inset; row += 1) {
    const start = Math.max(rows.left[row - inset], rows.left[row], rows.left[row + inset]) + inset;
    const end = Math.min(rows.right[row - inset], rows.right[row], rows.right[row + inset]) - inset;
    if (end - start < minSpan) continue;
    const yy = box.y + row;
    for (let x = start; x <= end; x += 1) {
      if (rows.mask[row * box.width + x - box.x] === 2) continue;
      const i = (yy * width + x) * 4;
      if (data[i + 3] < minAlpha) continue;
      const tone = luminance(data[i], data[i + 1], data[i + 2]) - background;
      const difference = lightInk ? tone
        : colorDifference(data[i], data[i + 1], data[i + 2], color);
      const stroke = faintMask ? faintMask[row * box.width + x - box.x] : difference >= threshold;
      if (!stroke) continue;
      px += 1;
      contrast += difference;
      if (difference >= Math.abs(tone) + 10) chromatic += 1;
      inkRows[row] += 1;
      inkColumns[x - box.x] += 1;
      inkLeft[row] = Math.min(inkLeft[row], x);
      inkRight[row] = Math.max(inkRight[row], x);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, yy);
      maxY = Math.max(maxY, yy);
    }
  }

  if (px < 5 || px > component.size * .43) return null;
  const ink = rect(minX, minY, maxX - minX + 1, maxY - minY + 1);
  if (ink.width < 2 || ink.height < 2 || ink.width > box.width * .94 || ink.height > box.height * .91) return null;
  // A real single comma or dot can cover far less of a balloon than a syllable.
  const compact = ink.width <= Math.max(9, box.width * .24) && ink.height <= Math.max(9, box.height * .23)
    && Math.abs(ink.x + ink.width / 2 - box.x - box.width / 2) <= box.width * .30
    && Math.abs(ink.y + ink.height / 2 - box.y - box.height / 2) <= box.height * .34;
  if (px < component.size * .0008 && !compact) return null;
  const runs = [];
  for (let row = 0; row < inkRows.length; row += 1) {
    if (inkRows[row] < 2) continue;
    const last = runs.at(-1);
    if (!last || row - last.bottom > 3) {
      runs.push({ top: row, bottom: row, left: inkLeft[row], right: inkRight[row] });
    } else {
      last.bottom = row;
      last.left = Math.min(last.left, inkLeft[row]);
      last.right = Math.max(last.right, inkRight[row]);
    }
  }
  const lines = runs.map(({ top, bottom, left, right }) => rect(left, box.y + top, right - left + 1, bottom - top + 1));
  const lineHeight = Math.max(6, ...lines.map(line => line.height));
  const palePaper = Math.min(...color) >= 210 && Math.max(...color) - Math.min(...color) <= 20;
  return { ink, px, inkRows, inkColumns, lineHeight, faintInk: Boolean(faintMask) || palePaper && contrast / px < 76,
    localInk: !faintMask && chromatic >= px * .24,
    lines: lines.filter(line => line.height >= lineHeight * .42) };
}

function componentPixels(image, { x, y, width, height }) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const start = ((y + row) * image.width + x) * 4;
    data.set(image.data.subarray(start, start + width * 4), row * width * 4);
  }
  return { data, width, height };
}

function traceFaintInk(image, component, rows) {
  const pixels = componentPixels(image, component.box);
  const { data, width, height } = pixels;
  const radius = Math.max(5, Math.min(18, Math.round(Math.min(width, height) * .07)));
  const background = luminance(...component.color);
  const strokes = Math.min(...component.color) >= 210
    ? Uint8Array.from({ length: width * height }, (_, i) =>
      Number(background - luminance(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]) >= 9))
    : localDarkInk(pixels, radius);
  return traceInk(image, component, rows, strokes);
}

function traceLightInk(image, component, rows, current) {
  const { width, height } = component.box;
  const radius = Math.max(4, Math.min(13, Math.round(Math.min(width, height) * .065)));
  const pixels = componentPixels(image, component.box);
  const contrast = localInkContrast(pixels, radius, {
    minAlpha: TRANSLUCENT_BALLOON_ALPHA, light: true,
  }).map((value, index) => {
    const i = index * 4;
    return colorDifference(pixels.data[i], pixels.data[i + 1], pixels.data[i + 2], component.color) >= 14 ? value : 0;
  });
  const trace = floor => traceInk(image, component, rows, contrast.map(value => Number(value >= floor)));
  let local = trace(18);
  // A noisy fill can connect otherwise separate rows of bright lettering.
  if (!local || local.ink.height > height * .68) local = trace(34);
  if (!local || !local.lines.length || local.ink.height > height * .74) return current;
  if (current && local.lines.length <= current.lines.length && current.ink.height <= local.ink.height * 1.42) return current;
  return { ...local, faintInk: false, localInk: true };
}

function bodyBox(box, rows) {
  const good = [];
  for (let row = 0; row < box.height; row += 1) {
    if (rows.right[row] - rows.left[row] >= box.width * .61) good.push(row);
  }
  if (!good.length) return box;
  const y = box.y + good[0];
  const height = good.at(-1) - good[0] + 1;
  return rect(box.x, y, box.width, height);
}

function columnEdges(box, rows) {
  const top = new Int16Array(box.width).fill(box.height);
  const bottom = new Int16Array(box.width).fill(-1);
  for (let row = 0; row < box.height; row += 1) {
    for (let x = rows.left[row] - box.x; x <= rows.right[row] - box.x; x += 1) {
      if (rows.mask[row * box.width + x] === 2) continue;
      top[x] = Math.min(top[x], row);
      bottom[x] = row;
    }
  }
  return [top, bottom];
}

function lobeCut(start, end, ink, crossSize) {
  const length = ink.length;
  if (length < 72) return null;
  const spans = Array.from(start, (edge, i) => Math.max(0, end[i] - edge + 1));
  const peaks = reverse => {
    const indices = new Int16Array(length);
    let best = reverse ? length - 1 : 0;
    for (let i = 0; i < length; i += 1) {
      const index = reverse ? length - 1 - i : i;
      if (spans[index] > spans[best]) best = index;
      indices[index] = best;
    }
    return indices;
  };
  const before = peaks(false);
  const after = peaks(true);
  const tally = new Uint32Array(length + 1);
  for (let i = 0; i < length; i += 1) tally[i + 1] = tally[i] + Number(ink[i] >= 2);
  const gutter = Math.max(4, Math.round(Math.min(crossSize, length) * .025));
  const shoulder = Math.max(9, Math.round(length * .10));
  let best = null;
  // A cut needs a clear passage between two substantial lobes and clear of the lettering.
  for (let i = Math.ceil(length * .22); i < length * .78; i += 1) {
    if (tally[i + gutter + 1] !== tally[i - gutter]) continue;
    const first = before[i - shoulder];
    const second = after[i + shoulder];
    const broad = Math.min(spans[first], spans[second]);
    if (broad < Math.max(24, crossSize * .46)) continue;
    const shift = Math.abs((start[first] + end[first] - start[second] - end[second]) / 2) / broad;
    const bothRead = tally[i] >= 3 && tally[length] - tally[i] >= 3;
    const neck = (spans[i - 2] + spans[i - 1] + spans[i] + spans[i + 1] + spans[i + 2]) / 5 / broad;
    const limit = shift >= .17 ? (bothRead ? .955 : .92) : (bothRead ? .87 : .78);
    if (neck >= limit) continue;
    const score = 1 - neck + Math.min(.05, shift * .1) + Number(bothRead);
    if (!best || score > best.score) best = { index: i, score };
  }
  return best;
}

function cropLobe(component, rows, crop) {
  const { box, color, fillAlpha, lightInk } = component;
  let x0 = crop.x + crop.width;
  let x1 = crop.x - 1;
  let y0 = crop.y + crop.height;
  let y1 = crop.y - 1;
  const left = new Int16Array(crop.height).fill(box.x + box.width);
  const right = new Int16Array(crop.height).fill(-1);
  for (let i = 0; i < crop.height; i += 1) {
    const y = crop.y + i;
    const row = y - box.y;
    const offset = row * box.width - box.x;
    let low = Math.max(crop.x, rows.left[row]);
    let high = Math.min(crop.x + crop.width - 1, rows.right[row]);
    while (low <= high && rows.mask[offset + low] === 2) low += 1;
    while (high >= low && rows.mask[offset + high] === 2) high -= 1;
    if (low > high) continue;
    left[i] = low;
    right[i] = high;
    x0 = Math.min(x0, low);
    x1 = Math.max(x1, high);
    y0 = Math.min(y0, y);
    y1 = y;
  }
  if (x1 - x0 < 23 || y1 - y0 < 23) return null;
  const bounds = rect(x0, y0, x1 - x0 + 1, y1 - y0 + 1);
  const mask = new Uint8Array(area(bounds));
  let size = 0;
  for (let i = 0; i < bounds.height; i += 1) {
    const offset = (y0 + i - box.y) * box.width + x0 - box.x;
    const cells = rows.mask.subarray(offset, offset + bounds.width);
    mask.set(cells, i * bounds.width);
    for (const cell of cells) if (cell === 1) size += 1;
  }
  if (size < area(bounds) * .44) return null;
  return { component: { box: bounds, color, size, fillAlpha, lightInk }, rows: {
    left: left.subarray(y0 - crop.y, y1 - crop.y + 1), right: right.subarray(y0 - crop.y, y1 - crop.y + 1), mask,
  } };
}

function splitSteppedBoxes(component, rows, details) {
  const { box } = component;
  const { width, height } = box;
  if (width < 84 || height < 84 || details.lines.length < 2) return null;
  const first = Math.floor(height * .19);
  const last = height - first - 1;
  const upper = [rows.left[first], rows.right[first]];
  const lower = [rows.left[last], rows.right[last]];
  const shift = lower[0] - upper[0];
  const farShift = lower[1] - upper[1];
  const overlap = Math.min(upper[1], lower[1]) - Math.max(upper[0], lower[0]) + 1;
  if (Math.sign(shift) !== Math.sign(farShift) || Math.min(Math.abs(shift), Math.abs(farShift)) < width * .10
    || Math.max(Math.abs(shift), Math.abs(farShift)) < width * .13
    || overlap < width * .08 || Math.min(upper[1] - upper[0], lower[1] - lower[0]) < width * .39) return null;

  const leftCenter = Math.round((upper[0] + lower[0]) / 2);
  const rightCenter = Math.round((upper[1] + lower[1]) / 2);
  const upperX = shift > 0 ? leftCenter : rightCenter;
  const lowerX = shift > 0 ? rightCenter : leftCenter;
  const contains = (rowLeft, row, x) => rowLeft <= x && rows.right[row] >= x;
  const upperEnd = rows.left.findLastIndex((edge, row) => contains(edge, row, upperX)) + 1;
  const lowerStart = rows.left.findIndex((edge, row) => contains(edge, row, lowerX));
  if (lowerStart < height * .23 || upperEnd > height * .77 || lowerStart > upperEnd
    || upperEnd - lowerStart > height * .26 || details.inkRows.subarray(lowerStart, upperEnd).some(count => count >= 2)) return null;

  // Overlapping rectangles widen at the join, so there is no neck between them.
  const tolerance = Math.max(3, width * .024);
  const joined = [Math.min(upper[0], lower[0]), Math.max(upper[1], lower[1])];
  let matching = 0;
  for (let row = 0; row < height; row += 1) {
    const expected = row < lowerStart ? upper : row >= upperEnd ? lower : joined;
    if (Math.abs(rows.left[row] - expected[0]) <= tolerance && Math.abs(rows.right[row] - expected[1]) <= tolerance) matching += 1;
  }
  if (matching < height * .85) return null;
  const parts = [rect(upper[0], box.y, upper[1] - upper[0] + 1, upperEnd),
    rect(lower[0], box.y + lowerStart, lower[1] - lower[0] + 1, height - lowerStart)].map(crop => cropLobe(component, rows, crop));
  return parts.every(Boolean) ? parts : null;
}

function splitLobes(component, rows, details) {
  const { box } = component;
  if (Math.max(box.width, box.height) < 72 || Math.min(box.width, box.height) < 32) return null;
  const vertical = lobeCut(rows.left, rows.right, details.inkRows, box.width);
  const [top, bottom] = columnEdges(box, rows);
  const horizontal = lobeCut(top, bottom, details.inkColumns, box.height);
  if (!vertical && !horizontal) return null;
  const byRow = vertical && (!horizontal || vertical.score >= horizontal.score);
  const crops = byRow ? [rect(box.x, box.y, box.width, vertical.index),
    rect(box.x, box.y + vertical.index, box.width, box.height - vertical.index)]
    : [rect(box.x, box.y, horizontal.index, box.height),
      rect(box.x + horizontal.index, box.y, box.width - horizontal.index, box.height)];
  const halves = crops.map(crop => cropLobe(component, rows, crop));
  return halves.every(Boolean) ? halves : null;
}

function hasClosedContour(image, component, rows, body) {
  const { box, size, color, lightInk } = component;
  const narrow = Math.min(body.width, body.height);
  // The body trims the rounded ends, which can make a wide oval look too narrow.
  const elongated = Math.max(body.width, body.height) > narrow * 4
    && Math.max(box.width, box.height) > Math.min(box.width, box.height) * 4;
  if (narrow < 24 || elongated || size < area(box) * (lightInk ? .47 : .57)) return false;
  const x = centerX(body);
  const y = centerY(body);
  const inside = (px, py) => px >= box.x && px < box.x + box.width && py >= box.y && py < box.y + box.height
    && rows.mask[(py - box.y) * box.width + px - box.x] !== 2;
  if (!inside(Math.floor(x), Math.floor(y))) return false;

  const light = luminance(...color);
  const edgeDepth = Math.max(2, Math.min(5, Math.round(narrow * .04)));
  const strong = [0, 0, 0, 0];
  const subtle = [0, 0, 0, 0];
  const darkBody = light < 100 && size >= area(box) * .66;
  const darkContrast = Math.max(24, light * .52);
  for (let ray = 0; ray < 24; ray += 1) {
    const angle = (ray + .5) * Math.PI / 12;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    let step = 0;
    let px = Math.floor(x);
    let py = Math.floor(y);
    while (inside(px, py)) {
      step += 1;
      px = Math.floor(x + step * dx);
      py = Math.floor(y + step * dy);
    }
    let edge = 0;
    for (let offset = 0; offset < edgeDepth; offset += 1) {
      if (px < 0 || px >= image.width || py < 0 || py >= image.height) break;
      const i = (py * image.width + px) * 4;
      if (lightInk && image.data[i + 3] < TRANSLUCENT_BALLOON_ALPHA) { edge = 2; break; }
      if (lightInk || image.data[i + 3] >= 215) {
        const r = image.data[i];
        const g = image.data[i + 1];
        const b = image.data[i + 2];
        const contrast = Math.abs(luminance(r, g, b) - light);
        if (contrast >= 64) { edge = 2; break; }
        if (darkBody && contrast >= darkContrast
          && Math.abs(r - color[0]) + Math.abs(g - color[1]) + Math.abs(b - color[2]) >= 64) edge = 1;
      }
      px = Math.floor(x + (step + offset + 1) * dx);
      py = Math.floor(y + (step + offset + 1) * dy);
    }
    const sector = Math.floor(ray / 6);
    if (edge === 2) strong[sector] += 1;
    if (edge) subtle[sector] += 1;
  }
  const enclosed = (edges, perSector, total) => edges.every(count => count >= perSector)
    && edges.reduce((sum, count) => sum + count, 0) >= total;
  return enclosed(strong, 4, 19) || (darkBody && enclosed(subtle, 5, 22));
}

// Rays can leave the white center connected to the background at full resolution.
function lightCavities(image, cell) {
  const { width, height, data } = image;
  const columns = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const solid = new Uint8Array(columns * rows);
  for (let y = 0; y < rows; y += 1) {
    const bottom = Math.min(height, (y + 1) * cell);
    for (let x = 0; x < columns; x += 1) {
      const right = Math.min(width, (x + 1) * cell);
      const size = (right - x * cell) * (bottom - y * cell);
      let bright = 0;
      let dark = 0;
      for (let py = y * cell; py < bottom; py += 1) {
        for (let px = x * cell; px < right; px += 1) {
          const i = (py * width + px) * 4;
          if (data[i + 3] < 215) continue;
          const gray = luminance(data[i], data[i + 1], data[i + 2]);
          if (gray >= 209) bright += 1;
          else if (gray < 116) dark += 1;
        }
      }
      solid[y * columns + x] = Number(bright < size * .62 || dark >= size * .14);
    }
  }
  const offsets = [-columns - 1, -columns, -columns + 1, -1, 0, 1, columns - 1, columns, columns + 1];
  const spread = solid.slice();
  const light = new Uint8Array(solid.length).fill(1);
  for (let y = 1; y < rows - 1; y += 1) {
    for (let x = 1; x < columns - 1; x += 1) {
      const i = y * columns + x;
      spread[i] = Number(offsets.some(offset => solid[i + offset]));
    }
  }
  for (let y = 1; y < rows - 1; y += 1) {
    for (let x = 1; x < columns - 1; x += 1) {
      const i = y * columns + x;
      light[i] = Number(!offsets.every(offset => spread[i + offset]));
    }
  }
  return inkComponents(light, columns, rows).filter(part => part.left > 0 && part.right < columns - 1
    && part.top > 0 && part.bottom < rows - 1 && part.fill > .58
    && Math.min(part.w, part.h) * cell >= 64 && Math.max(part.w, part.h) <= Math.min(part.w, part.h) * 2.35)
    .map(part => rect(part.left * cell, part.top * cell, part.w * cell, part.h * cell));
}

function hasRadialStrokes({ width, height, data }, box) {
  const hits = [0, 0, 0, 0];
  for (const radius of [1.04, 1.18, 1.32, 1.47]) {
    for (let sector = 0; sector < hits.length; sector += 1) {
      let transitions = 0;
      let previous = null;
      let dark = 0;
      let samples = 0;
      for (let point = 0; point < 64; point += 1) {
        const angle = (sector + point / 64) * Math.PI / 2;
        const x = Math.round(centerX(box) + Math.cos(angle) * box.width / 2 * radius);
        const y = Math.round(centerY(box) + Math.sin(angle) * box.height / 2 * radius);
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const i = (y * width + x) * 4;
        const gray = luminance(data[i], data[i + 1], data[i + 2]);
        const shade = data[i + 3] >= 215 && gray < 120;
        samples += 1;
        dark += Number(shade);
        if (previous != null && previous !== shade) transitions += 1;
        previous = shade;
      }
      if (samples >= 42 && dark >= samples * .10 && dark <= samples * .87 && transitions >= 10) hits[sector] += 1;
    }
  }
  return hits.filter(Boolean).length >= 3 && hits.reduce((a, b) => a + b, 0) >= 5;
}

function burstInterior(image, cavity, cell) {
  // The coarse cavity can extend between ray tips. Keep the center away from those strokes.
  const insetX = Math.round(cavity.width * .10);
  const insetY = Math.round(cavity.height * .10);
  const box = rect(cavity.x + insetX, cavity.y + insetY, cavity.width - 2 * insetX, cavity.height - 2 * insetY);
  const left = new Int16Array(box.height);
  const right = new Int16Array(box.height);
  const mask = new Uint8Array(area(box)).fill(2);
  const { data, width } = image;
  const channels = [0, 0, 0];
  let samples = 0;
  let size = 0;
  for (let row = 0; row < box.height; row += 1) {
    const y = (2 * row + 1) / box.height - 1;
    const span = Math.sqrt(1 - y * y) * box.width;
    left[row] = Math.ceil(centerX(box) - span / 2);
    right[row] = Math.floor(centerX(box) + span / 2) - 1;
    mask.fill(1, row * box.width + left[row] - box.x, row * box.width + right[row] + 1 - box.x);
    size += right[row] - left[row] + 1;
    if (row % cell) continue;
    for (let x = left[row]; x <= right[row]; x += cell) {
      const i = ((box.y + row) * width + x) * 4;
      if (data[i + 3] < 215 || luminance(data[i], data[i + 1], data[i + 2]) < 209) continue;
      for (let channel = 0; channel < 3; channel += 1) channels[channel] += data[i + channel];
      samples += 1;
    }
  }
  const color = samples ? channels.map(sum => Math.round(sum / samples)) : [255, 255, 255];
  return { component: { box, color, size }, rows: { left, right, mask } };
}

function findBalloonComponents(image, imageBox, sourceHeight, sourceWidth, selection, traceImage, darkBackground) {
  const { width, height, data } = image;
  const numberPixels = width * height;
  const queue = new Int32Array(numberPixels);
  const visited = new Uint8Array(numberPixels);
  const scaleX = imageBox.width / width;
  const scaleY = imageBox.height / height;
  const toPage = box => rect(imageBox.x + box.x * scaleX, imageBox.y + box.y * scaleY, box.width * scaleX, box.height * scaleY);
  const regions = [];
  const minSide = Math.max(16, width * .024);
  const maxWidth = width * (selection ? .97 : .94);
  const maxHeight = height * .97;
  const maxArea = width * height * (selection ? .9 : .82);
  const outline = ({ box, color, size, fillAlpha, lightInk }, rows, details, closedContour, enclosingBounds) => ({
    bounds: toPage(box),
    body: toPage(bodyBox(box, rows)),
    ink: toPage(details.ink),
    color,
    ...(fillAlpha && { fillAlpha }),
    ...(lightInk && { lightInk }),
    scaleX,
    scaleY,
    originX: imageBox.x,
    rows,
    gridLeft: box.x,
    gridWidth: box.width,
    rowTop: imageBox.y + box.y * scaleY,
    lineHeight: details.lineHeight * scaleY,
    lines: details.lines.map(toPage),
    faintInk: details.faintInk,
    ...(details.localInk && { localInk: true }),
    closedContour,
    enclosingBounds,
    quality: Math.min(1, 1.25 * size / area(box)) * Math.min(1, details.px / (size * .004)),
  });

  for (let i = 0; i < numberPixels; i += 1) {
    if (visited[i]) continue;
    const pixel = i * 4;
    const alpha = data[pixel + 3];
    if (darkBackground ? alpha < TRANSLUCENT_BALLOON_ALPHA
      || luminance(data[pixel], data[pixel + 1], data[pixel + 2]) > maxDarkFill : alpha < 215) continue;
    const component = expandComponent(image, i, queue, visited, darkBackground);
    const { box, size } = component;
    if (size < 100 || box.width < minSide || box.height < minSide) continue;
    const oversized = box.width > maxWidth || box.height > maxHeight || area(box) > maxArea;
    if (oversized && (!darkBackground || size > maxArea || size > area(box) * .85)) continue;
    if (box.width > box.height * 6.5 || box.height > box.width * 6 || size < area(box) * .45) continue;
    if (sourceWidth && ((box.x <= 1 && imageBox.x > 0) || (box.x + box.width >= width - 1 && imageBox.x + imageBox.width < sourceWidth))) continue;
    if (box.y <= 1 && imageBox.y > 0) continue;
    if (box.y + box.height >= height - 1 && imageBox.y + imageBox.height < sourceHeight) continue;
    if (darkBackground) {
      component.fillAlpha = translucentFillAlpha(data, queue, size);
      component.lightInk = true;
    }
    const rows = describeComponent(component, queue, image);
    const darkFill = luminance(...component.color) <= (darkBackground ? averageDarkFill : 100);
    const paleFill = Math.min(...component.color) >= 210;
    if (darkBackground && !darkFill) continue;
    let details = traceInk(traceImage, component, rows);
    const closedContour = (details || darkFill || paleFill) && hasClosedContour(image, component, rows, bodyBox(box, rows));
    const faintFill = !darkBackground && (darkFill || paleFill);
    if (darkBackground && closedContour) details = traceLightInk(traceImage, component, rows, details);
    if (!details && closedContour && faintFill) details = traceFaintInk(traceImage, component, rows);
    if (!details || (darkBackground && !closedContour)) continue;
    const stepped = closedContour && splitSteppedBoxes(component, rows, details);
    if (oversized && !stepped) continue;

    const region = outline(component, rows, details, closedContour);
    if (closedContour) {
      const halves = stepped || splitLobes(component, rows, details);
      const parts = halves?.flatMap(part => {
        let text = traceInk(traceImage, part.component, part.rows)
          ?? (faintFill ? traceFaintInk(traceImage, part.component, part.rows) : null);
        if (darkBackground && details.localInk) text = traceLightInk(traceImage, part.component, part.rows, text);
        if (!text) return [];
        const partRegion = outline(part.component, part.rows, text, true, region.bounds);
        if (stepped) partRegion.steppedBox = true;
        return [partRegion];
      });
      if (stepped && parts.length !== 2) {
        if (oversized) continue;
      } else if (parts?.length) region.parts = parts;
    }
    regions.push(region);
  }

  if (!darkBackground && Math.min(width, height) >= 96) {
    const cell = Math.max(5, Math.round(Math.min(width, height) / 110));
    for (const cavity of lightCavities(image, cell)) {
      if (!hasRadialStrokes(image, cavity)) continue;
      const { component, rows } = burstInterior(image, cavity, cell);
      const details = traceInk(image, component, rows);
      const box = component.box;
      if (!details || details.ink.width > box.width * .91 || details.ink.height > box.height * .64
        || Math.abs(centerX(details.ink) - centerX(box)) > box.width * .24
        || Math.abs(centerY(details.ink) - centerY(box)) > box.height * .24) continue;
      const ink = toPage(details.ink);
      if (regions.some(region => containsBalloonInk(region, ink))) continue;
      const region = outline(component, rows, details, true);
      region.burst = true;
      region.quality = Math.min(region.quality, .94);
      regions.push(region);
    }
  }

  return regions;
}

function hasDarkFill({ data }) {
  let darkPixels = 0;
  for (let pixel = 0; pixel < data.length; pixel += 64) {
    const alpha = data[pixel + 3];
    if (alpha >= TRANSLUCENT_BALLOON_ALPHA
      && luminance(data[pixel], data[pixel + 1], data[pixel + 2]) <= averageDarkFill && ++darkPixels >= 36) return true;
  }
  return false;
}

export function findBalloons(image, imageBox, sourceHeight, sourceWidth = null, { selection = false, traceImage = image } = {}) {
  const regions = findBalloonComponents(image, imageBox, sourceHeight, sourceWidth, selection, traceImage, false);
  // Follow the dark body across color and opacity changes, then look for bright strokes inside it.
  if (traceImage === image && hasDarkFill(image)) {
    mergeBalloons(regions, findBalloonComponents(image, imageBox, sourceHeight, sourceWidth, selection, image, true));
  }
  return regions;
}

export function recoverGappedBalloons(image, imageBox, sourceHeight, sourceWidth, { selection = false } = {}) {
  const { width, height, data } = image;
  const radius = Math.min(8, Math.max(4, Math.round(width * .01)));
  const walls = new Uint8Array(width * height);
  for (let i = 0; i < walls.length; i += 1) {
    const pixel = i * 4;
    walls[i] = Number(data[pixel + 3] >= 215 && Math.min(data[pixel], data[pixel + 1], data[pixel + 2]) < 218);
  }
  // Close narrow breaks in the outline for detection. Read the text in the original pixels.
  const distance = distanceToMarks(walls, width, height, radius);
  const gaps = new Uint8Array(distance.length);
  for (let i = 0; i < gaps.length; i += 1) gaps[i] = Number(distance[i] > radius);
  const sealed = distanceToMarks(gaps, width, height, radius);
  const pixels = new Uint8ClampedArray(data);
  for (let i = 0; i < walls.length; i += 1) {
    if (!walls[i] && sealed[i] > radius) pixels.fill(70, i * 4, i * 4 + 3);
  }
  const candidates = findBalloons({ width, height, data: pixels }, imageBox, sourceHeight, sourceWidth, { selection, traceImage: image });
  return candidates.filter(region => region.closedContour && !region.burst && Math.min(...region.color) >= 237
    && region.bounds.width >= 60 && region.bounds.height >= 57 && region.ink.width >= 24 && region.ink.height >= 14
    && region.quality >= .68);
}

export const separateBalloons = regions => regions.flatMap(region => region.parts ?? [region]);

export function inBalloon(region, x, y, padding = 0) {
  if (region.narration) {
    const { bounds } = region;
    return x >= bounds.x + padding && x < bounds.x + bounds.width - padding
      && y >= bounds.y + padding && y < bounds.y + bounds.height - padding;
  }
  const { left, right, mask } = region.rows;
  const row = Math.floor((y - region.rowTop) / region.scaleY);
  if (row < padding || row >= left.length - padding) return false;
  const xx = (x - region.originX) / region.scaleX;
  return xx >= Math.max(left[row - padding], left[row], left[row + padding]) + padding
    && xx < Math.min(right[row - padding], right[row], right[row + padding]) + 1 - padding
    && mask[row * region.gridWidth + Math.floor(xx) - region.gridLeft] !== 2;
}

export function containsBalloonInk(region, ink, dotted = false, footprint = null) {
  if (region?.narration) {
    return !dotted && inBalloon(region, ink.x, ink.y) && inBalloon(region, ink.x + ink.width, ink.y + ink.height);
  }
  if (!region?.closedContour && (!region?.caption || dotted)) return false;
  const narrow = Math.min(region.gridWidth, region.rows.left.length);
  const inkHeight = Math.min(ink.width / region.scaleX, ink.height / region.scaleY);
  const inset = dotted ? Math.max(3, Math.round(narrow * .075))
    : region.burst ? 2 : Math.max(2, Math.round(Math.min(narrow * .045, inkHeight * .22)));
  const enclosed = footprint?.length ? footprint.every(([x, y]) => inBalloon(region, x, y, inset))
    : [ink.x, centerX(ink), ink.x + ink.width].every(x =>
      [ink.y, centerY(ink), ink.y + ink.height].every(y => inBalloon(region, x, y, inset)));
  if (enclosed) return true;
  // A gradient can interrupt the fill mask near the corners of a line's box.
  return Boolean(region.localInk && !dotted && inBalloon(region, centerX(ink), centerY(ink), inset)
    && region.lines.some(track => overlapRatio(ink, track) * Math.min(area(ink), area(track))
      >= Math.max(area(ink), area(track)) * .88));
}

export function balloonForInk(regions, ink, accepts = null) {
  let match = null;
  for (const region of regions) {
    if (overlapRatio(region.bounds, ink) < .64 || area(ink) > area(region.bounds) * .78) continue;
    if (accepts ? !accepts(region, ink) : !inBalloon(region, centerX(ink), centerY(ink))) continue;
    if (!match || area(region.bounds) < area(match.bounds)) match = region;
  }
  return match;
}

export function mergeBalloons(existing, additions) {
  for (const region of additions) {
    const match = existing.findIndex(other => overlapRatio(region.bounds, other.bounds) > .84
      && Math.min(area(region.bounds), area(other.bounds)) > .64 * Math.max(area(region.bounds), area(other.bounds)));
    if (match < 0) existing.push(region);
    else {
      const previous = existing[match];
      const prefer = Boolean(region.lightInk) !== Boolean(previous.lightInk) ? region.lightInk
        : region.quality > previous.quality || (region.quality === previous.quality && region.scaleX < previous.scaleX);
      if (prefer) existing[match] = region;
    }
  }
}
