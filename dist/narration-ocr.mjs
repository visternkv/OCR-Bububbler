import { luminance } from "./balloons.mjs";
import { distanceToMarks, inkComponents } from "./ink-components.mjs";
import { adaptiveColor, adaptiveTones, flatColorInk, flatColorPalette, localDarkInk, localInkContrast } from "./ink-contrast.mjs";
import { clamp, overlapRatio, padRect, rect, unionRects } from "./model.mjs";
import { findEllipsisExclamations, trailingEllipses } from "./punctuation-ocr.mjs";

const midX = box => box.x + box.width / 2;
const midY = box => box.y + box.height / 2;
const sizeOf = ({ width, height }) => width * height;
const directions = [[1, 0], [0, 1], [1, 1], [1, -1]];
const FLAT_COLOR_BONUS = 11;

export const rimFillMode = mode => mode === "dark-outline-fill" || mode === "colored-rim-fill";

function pixelTones({ data, width, height }) {
  const tones = new Uint8Array(width * height);
  for (let i = 0; i < tones.length; i += 1) {
    const pixel = i * 4;
    tones[i] = data[pixel + 3] >= 210 ? luminance(data[pixel], data[pixel + 1], data[pixel + 2]) : 255;
  }
  return tones;
}

function hasTransparentBackdrop({ data, width, height }, fraction = .55) {
  const step = Math.max(1, Math.floor(width * height / 512)) * 4;
  let clear = 0;
  let sampled = 0;
  for (let i = 3; i < data.length; i += step) {
    clear += Number(data[i] < 96);
    sampled += 1;
  }
  return clear >= sampled * fraction;
}

function opacityInk({ data, width, height }) {
  const marks = new Uint8Array(width * height);
  // Dense lettering survives a change in hue or fill. A faint halo does not.
  for (let i = 0; i < marks.length; i += 1) marks[i] = Number(data[i * 4 + 3] >= 175);
  return marks;
}

function hasInkContrast(value, background) {
  const contrast = background - value;
  return (background >= 135 && contrast >= 31) || (value <= 76 && background >= 100 && contrast >= 38);
}

function contrastInk(tones, { data, width, height }, radius, mode) {
  const light = mode === "light";
  const foreground = light ? tones.map(value => 255 - value) : tones;
  const stride = width + 1;
  const integral = new Uint32Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      sum += data[i * 4 + 3] < 210 ? 255 : foreground[i];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + sum;
    }
  }
  const marks = new Uint8Array(tones.length);
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const value = foreground[i];
      if (value > 143 || data[i * 4 + 3] < 210) continue;
      const left = Math.max(0, x - radius);
      const right = Math.min(width, x + radius + 1);
      const sum = integral[bottom * stride + right] - integral[bottom * stride + left]
        - integral[top * stride + right] + integral[top * stride + left];
      const background = sum / ((right - left) * (bottom - top));
      marks[i] = Number(hasInkContrast(value, background));
    }
  }
  return marks;
}

function contrastInkPair(tones, image, radius) {
  const { data, width, height } = image;
  for (let offset = 3; offset < data.length; offset += 4) {
    if (data[offset] < 210) {
      return { dark: contrastInk(tones, image, radius, "dark"), light: contrastInk(tones, image, radius, "light") };
    }
  }

  // On opaque artwork, the inverted sum is 255 times the sample count minus the original sum.
  const stride = width + 1;
  const integral = new Uint32Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    const index = y * width;
    let sum = 0;
    for (let x = 0; x < width; x += 1) {
      sum += tones[index + x];
      integral[row + stride + x + 1] = integral[row + x + 1] + sum;
    }
  }
  const dark = new Uint8Array(tones.length);
  const light = new Uint8Array(tones.length);
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height, y + radius + 1);
    const upper = top * stride;
    const lower = bottom * stride;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const value = tones[i];
      const left = Math.max(0, x - radius);
      const right = Math.min(width, x + radius + 1);
      const count = (right - left) * (bottom - top);
      const sum = integral[lower + right] - integral[lower + left] - integral[upper + right] + integral[upper + left];
      if (value <= 143) dark[i] = Number(hasInkContrast(value, sum / count));
      if (value >= 112) light[i] = Number(hasInkContrast(255 - value, (255 * count - sum) / count));
    }
  }
  return { dark, light };
}

export function exteriorOfOutlines(outline, width, height) {
  const exterior = new Uint8Array(outline.length);
  const queue = new Int32Array(outline.length);
  let count = 0;
  const visit = i => {
    if (outline[i] || exterior[i]) return;
    exterior[i] = 1;
    queue[count++] = i;
  };
  for (let x = 0; x < width; x += 1) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y += 1) {
    visit(y * width);
    visit(y * width + width - 1);
  }
  for (let next = 0; next < count; next += 1) {
    const i = queue[next];
    const x = i % width;
    if (x > 0) visit(i - 1);
    if (x < width - 1) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i < outline.length - width) visit(i + width);
  }
  return exterior;
}

function outlineBrackets(outline, width, height, radius) {
  const touches = (x, y, dx, dy) => {
    for (let step = 1; step <= radius; step += 1) {
      const px = x + dx * step;
      const py = y + dy * step;
      if (px < 0 || px >= width || py < 0 || py >= height) return false;
      if (outline[py * width + px]) return true;
    }
    return false;
  };
  return (x, y) => directions.some(([dx, dy]) => touches(x, y, dx, dy) && touches(x, y, -dx, -dy));
}

function outlinedInk(tones, { data, width, height }, radius, inverted = false, localContrast = null) {
  const outline = new Uint8Array(tones.length);
  let hasOutline = false;
  for (let i = 0; i < tones.length; i += 1) {
    const tone = inverted ? 255 - tones[i] : tones[i];
    const pixel = i * 4;
    if (tone < 174 || data[pixel + 3] < 210) continue;
    const dark = Math.min(data[pixel], data[pixel + 1], data[pixel + 2]);
    const light = Math.max(data[pixel], data[pixel + 1], data[pixel + 2]);
    const neutral = inverted ? tone >= 186 && light <= 110 : tone >= 220 && dark >= 187;
    if (neutral || light - dark >= 26 && localContrast?.[i]) {
      outline[i] = 1;
      hasOutline = true;
    }
  }
  if (!hasOutline) return outline;
  const exterior = exteriorOfOutlines(outline, width, height);
  const nearby = distanceToMarks(outline, width, height, radius);
  const bracketed = outlineBrackets(outline, width, height, radius);
  const marks = new Uint8Array(tones.length);
  // Check both sides of each stroke to exclude the surrounding background.
  for (let i = 0; i < tones.length; i += 1) {
    const fill = inverted ? 255 - tones[i] : tones[i];
    if (fill > 153 || exterior[i] || nearby[i] > radius) continue;
    const x = i % width;
    const y = Math.floor(i / width);
    marks[i] = Number(bracketed(x, y));
  }
  return marks;
}

function darkOutlineFill(tones, { data, width, height }) {
  const outline = new Uint8Array(tones.length);
  let count = 0;
  for (let i = 0; i < outline.length; i += 1) {
    const at = i * 4;
    if (tones[i] > 81 || data[at + 3] < 185 || Math.max(data[at], data[at + 1], data[at + 2]) > 122) continue;
    outline[i] = 1;
    count += 1;
  }
  if (count < 24) return outline.fill(0);
  const outside = exteriorOfOutlines(outline, width, height);
  let enclosed = 0;
  const inside = outside.map((value, i) => {
    const fill = Number(!value && !outline[i]);
    enclosed += fill;
    return fill;
  });
  if (enclosed < 18) return outline.fill(0);
  // Reach the outer rim without crossing a fill. Inner rims around letter counters stay isolated.
  const outerRim = exteriorOfOutlines(inside, width, height);
  const marks = new Uint8Array(outline.length);
  const queue = new Int32Array(outline.length);
  let end = 0;
  const add = i => {
    if (!inside[i]) return;
    inside[i] = 0;
    queue[end++] = i;
  };
  for (let i = width + 1; i < inside.length - width - 1; i += 1) {
    if (inside[i] && (outerRim[i - 1] || outerRim[i + 1] || outerRim[i - width] || outerRim[i + width])) add(i);
  }
  for (let next = 0; next < end; next += 1) {
    const i = queue[next];
    const at = i * 4;
    const peak = Math.max(data[at], data[at + 1], data[at + 2]);
    // A saturated fill can be as dark as its outline in luminance alone.
    const coloredFill = peak >= 125 && peak - Math.min(data[at], data[at + 1], data[at + 2]) >= 53;
    marks[i] = Number(data[at + 3] >= 185 && (tones[i] >= 89 || coloredFill));
    const x = i % width;
    if (x > 0) add(i - 1);
    if (x < width - 1) add(i + 1);
    if (i >= width) add(i - width);
    if (i < inside.length - width) add(i + width);
  }
  return marks;
}

function coloredRimFill(image, radius) {
  const { data, width, height } = image;
  const lightCenter = hasTransparentBackdrop(image, .06) ? 221 : 234;
  const rim = new Uint8Array(width * height);
  let surrounds = 0;
  let centers = 0;
  for (let i = 0; i < rim.length; i += 1) {
    const at = i * 4;
    if (data[at + 3] < 112) continue;
    const red = data[at];
    const green = data[at + 1];
    const blue = data[at + 2];
    const palest = Math.min(red, green, blue);
    if (palest >= lightCenter && data[at + 3] >= 178) centers += 1;
    if (Math.max(red, green, blue) - palest >= 36 && luminance(red, green, blue) <= 207) {
      rim[i] = 1;
      surrounds += 1;
    }
  }
  if (surrounds < 24 || centers < 24) return rim.fill(0);
  const exterior = exteriorOfOutlines(rim, width, height);
  const nearby = distanceToMarks(rim, width, height, radius);
  const bracketed = outlineBrackets(rim, width, height, radius);
  const fill = new Uint8Array(rim.length);
  for (let i = 0; i < fill.length; i += 1) {
    const at = i * 4;
    const palest = Math.min(data[at], data[at + 1], data[at + 2]);
    if (palest < lightCenter || data[at + 3] < 178) continue;
    // A glow can leave gaps in the contour. Only very light pixels between
    // opposite edges of the color may cross such gaps.
    fill[i] = Number(!exterior[i] || nearby[i] <= radius && palest >= 242 && bracketed(i % width, Math.floor(i / width)));
  }
  return fill;
}

function brightInkCore(tones, { data, width, height }, radius) {
  const core = new Uint8Array(tones.length);
  const stride = width + 1;
  const shadow = new Uint32Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    let darkCount = 0;
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      darkCount += Number(tones[i] <= 119 && data[i * 4 + 3] >= 180);
      shadow[row + stride + x + 1] = shadow[row + x + 1] + darkCount;
    }
  }
  if (shadow.at(-1) < Math.max(32, tones.length * .026)) return core;
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const at = i * 4;
      if (tones[i] < 166 || Math.min(data[at], data[at + 1], data[at + 2]) < 127 || data[at + 3] < 198) continue;
      const left = Math.max(0, x - radius);
      const right = Math.min(width, x + radius + 1);
      const darkCount = shadow[bottom * stride + right] - shadow[bottom * stride + left]
        - shadow[top * stride + right] + shadow[top * stride + left];
      core[i] = Number(darkCount >= (right - left) * (bottom - top) * .32);
    }
  }
  return core;
}

export function thinOutlineInk(image, radius, soft) {
  const { data, width, height } = image;
  const tones = pixelTones(image);
  const rimThreshold = soft ? 183 : 166;
  const inkThreshold = soft ? rimThreshold - 18 : 99;
  const outline = tones.map((tone, i) => {
    const at = i * 4;
    return Number(tone >= rimThreshold && data[at + 3] >= 210
      && Math.min(data[at], data[at + 1], data[at + 2]) >= rimThreshold - 22);
  });
  const closed = outline.slice();
  // Bridge single-pixel gaps from antialiasing before testing for an interior.
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      if (outline[i] || tones[i] >= rimThreshold) continue;
      closed[i] = Number(directions.some(([dx, dy]) => {
        const step = dx + dy * width;
        return outline[i - step] && outline[i + step];
      }));
    }
  }
  const outside = exteriorOfOutlines(closed, width, height);
  const nearby = distanceToMarks(outline, width, height, radius);
  const bracketed = outlineBrackets(outline, width, height, radius);
  return tones.map((tone, i) => {
    if (outside[i] || outline[i] || nearby[i] > radius || tone >= inkThreshold
      || !bracketed(i % width, Math.floor(i / width))) return 0;
    return soft ? Math.round(clamp((inkThreshold - tone) / (inkThreshold - 114), 0, 1) * 255) : 255;
  });
}

function hasLightBackdrop(tones) {
  const stride = Math.max(1, Math.floor(tones.length / 127));
  let light = 0;
  for (let i = 0; i < tones.length; i += stride) light += Number(tones[i] >= 178);
  return light >= Math.ceil(tones.length / stride) * .53;
}

function refineFill({ data }, marks) {
  const histogram = new Uint32Array(4096);
  const color = offset => (data[offset] >> 4) * 256 + (data[offset + 1] >> 4) * 16 + (data[offset + 2] >> 4);
  let count = 0;
  let peak = 0;
  for (let i = 0; i < marks.length; i += 1) {
    if (!marks[i]) continue;
    count += 1;
    const key = color(i * 4);
    histogram[key] += 1;
    if (histogram[key] > histogram[peak]) peak = key;
  }
  if (histogram[peak] < Math.max(24, count * .25)) return marks;
  const red = (peak >> 8) * 16 + 7;
  const green = ((peak >> 4) & 15) * 16 + 7;
  const blue = (peak & 15) * 16 + 7;
  const close = new Uint8Array(marks.length);
  let kept = 0;
  for (let i = 0; i < marks.length; i += 1) {
    if (!marks[i]) continue;
    const offset = i * 4;
    const difference = Math.abs(data[offset] - red) + Math.abs(data[offset + 1] - green) + Math.abs(data[offset + 2] - blue);
    close[i] = Number(difference <= 41);
    kept += close[i];
  }
  return kept >= count * .55 ? close : marks;
}

export function narrationInk(image, radius, mode, refine = false, inkColor = null) {
  if (mode === "alpha") return opacityInk(image);
  if (mode === "flat-color") return flatColorInk(image, inkColor);
  if (mode === "colored-rim-fill") return coloredRimFill(image, radius);
  if (mode === "local-contrast") return localInkContrast(image, radius).map(value => Number(value >= 17));
  if (mode === "local-dark") return localDarkInk(image, Math.round(radius * 1.5));
  if (mode === "black") return pixelTones(image).map(tone => Number(tone <= 62));
  if (mode === "color") {
    const marks = adaptiveColor(image, Math.round(radius * 1.5));
    return refine ? refineFill(image, marks) : marks;
  }
  if (mode === "soft-dark" || mode === "soft-light") {
    const { dark, light } = adaptiveTones(image, Math.round(radius * 1.5));
    return mode === "soft-dark" ? dark : light;
  }
  const tones = pixelTones(image);
  if (mode === "dark-outline-fill") return darkOutlineFill(tones, image);
  if (mode === "core-light") return brightInkCore(tones, image, Math.max(6, radius * 3));
  if (!mode.endsWith("outlined")) return contrastInk(tones, image, Math.round(radius * 1.5), mode);
  const inverted = mode === "inverse-outlined";
  const localContrast = contrastInk(tones, image, Math.round(radius * 1.5), inverted ? "dark" : "light");
  const marks = outlinedInk(tones, image, radius, inverted, localContrast);
  return refine ? refineFill(image, marks) : marks;
}

export function narrationEraseMask(image, radius, mode, inkColor = null) {
  const marks = narrationInk(image, radius, mode, false, inkColor);
  const reach = mode === "dark-outline-fill" ? Math.ceil(radius * 1.7) : radius;
  const distances = distanceToMarks(marks, image.width, image.height, reach);
  if (mode === "alpha") return distances.map((distance, i) =>
    Number(distance <= 1 || distance <= radius && image.data[i * 4 + 3] > 0));
  if (mode === "dark-outline-fill") {
    const { data } = image;
    return distances.map((distance, i) => {
      const at = i * 4;
      return Number(distance <= 1 || distance <= reach && data[at + 3] > 0
        && (data[at + 3] < 220 || luminance(data[at], data[at + 1], data[at + 2]) < 117));
    });
  }
  if (mode === "flat-color") return distances.map(distance => Number(distance <= Math.min(4, radius)));
  if (mode === "colored-rim-fill") return distances.map(distance => Number(distance <= radius));
  if (mode === "color" || mode === "soft-dark" || mode === "soft-light" || mode === "local-dark" || mode === "local-contrast") {
    return distances.map(distance => Number(distance <= 1));
  }
  const tones = pixelTones(image);
  for (let i = 0; i < marks.length; i += 1) {
    const distance = distances[i];
    if (mode.endsWith("outlined")) {
      const tone = mode === "inverse-outlined" ? 255 - tones[i] : tones[i];
      marks[i] = Number(distance <= 1 || (distance <= radius && tone >= 186));
    } else {
      const tone = mode === "light" || mode === "core-light" ? 255 - tones[i] : tones[i];
      marks[i] = Number(distance <= 1 || (distance <= radius * .7 && tone <= 171));
    }
  }
  return marks;
}

export function narrationTrackEraseMask(image, box, track, radius) {
  if (!track.fragments) return narrationEraseMask(image, radius, track.mode, track.inkColor);
  const merged = new Uint8Array(image.width * image.height);
  for (const fragment of track.fragments) {
    const mask = narrationEraseMask(image, Math.ceil(fragment.radius), fragment.mode, fragment.inkColor);
    const left = Math.max(0, Math.floor(fragment.box.x - box.x - radius));
    const right = Math.min(image.width, Math.ceil(fragment.box.x + fragment.box.width - box.x + radius));
    for (let row = 0; row < image.height; row += 1) {
      for (let x = left; x < right; x += 1) merged[row * image.width + x] |= mask[row * image.width + x];
    }
  }
  return merged;
}

function trackGeometry(parts, width, height, letterLimit, { vertical = false, short = false, findDots = false } = {}) {
  const glyphs = parts.filter(part => part.h >= 5 && part.h <= letterLimit
    && part.w <= part.h * 2.5 && part.pixels >= 6 && part.fill >= .105);
  const step = 12;
  const bins = Array.from({ length: Math.ceil(height / step) }, () => []);
  for (const part of glyphs) bins[Math.floor(part.y / step)].push(part);
  const signsByRow = Array.from({ length: bins.length }, () => []);
  for (const part of parts) signsByRow[Math.floor(part.y / step)].push(part);
  const used = new Set();
  const geometric = [];
  const boxFor = part => rect(part.left, part.top, part.w, part.h);
  for (const seed of glyphs.sort((a, b) => b.h - a.h)) {
    if (used.has(seed) || seed.h < 8) continue;
    const alignment = seed.h * (vertical ? .98 : .66);
    const margin = seed.h * (vertical ? .55 : .31);
    const first = Math.max(0, Math.floor((seed.y - alignment) / step));
    const last = Math.min(bins.length - 1, Math.floor((seed.y + alignment) / step));
    const aligned = [];
    for (let i = first; i <= last; i += 1) {
      for (const part of bins[i]) {
        if (!used.has(part) && Math.abs(part.y - seed.y) <= alignment && part.h <= seed.h * 1.36
          && part.top >= seed.top - margin && part.bottom <= seed.bottom + margin) aligned.push(part);
      }
    }
    const groups = [];
    for (const part of aligned.sort((a, b) => a.left - b.left)) {
      const group = groups.at(-1);
      if (!group || part.left - group.right > Math.max(8, seed.h * (vertical ? 1.65 : .92))) groups.push({ right: part.right, parts: [part] });
      else {
        group.right = Math.max(group.right, part.right);
        group.parts.push(part);
      }
    }
    const group = groups.find(candidate => candidate.parts.includes(seed))?.parts;
    if (!group || group.length < (vertical ? 5 : short ? 3 : 4)) continue;
    const box = unionRects(group.map(boxFor));
    const density = group.reduce((sum, part) => sum + part.pixels, 0) / sizeOf(box);
    const substantial = group.filter(part => part.h >= box.height * .29).length;
    if (box.width < box.height * (vertical ? 2.5 : 1.85) || box.width > width * .95 || box.height < 9 || density < .068 || density > .67
      || substantial < Math.max(3, box.width / box.height * .42)) continue;
    const smallSigns = [];
    const end = Math.min(signsByRow.length - 1, Math.floor((box.y + box.height * 1.1) / step));
    for (let row = Math.floor(box.y / step); row <= end; row += 1) {
      for (const part of signsByRow[row]) {
        if (part.h <= box.height * .35 && part.w <= box.height * 1.25
          && part.x >= box.x - box.height * .20 && part.x <= box.x + box.width + box.height * .75
          && part.top >= box.y && part.bottom <= box.y + box.height * 1.1) smallSigns.push(part);
      }
    }
    const terminalDash = smallSigns.some(part => part.left >= box.x + box.width - 1 && part.w >= box.height * .54
      && part.w > part.h * 4 && Math.abs(part.y - midY(box)) <= box.height * .19);
    const tail = findDots && trailingEllipses([...new Set([...group, ...smallSigns])], box.height);
    geometric.push({ box: unionRects([box, ...smallSigns.map(boxFor)]),
      score: substantial + Math.min(3, density * 8), terminalDash,
      ...(tail && { ellipses: { letters: unionRects(tail.words.map(boxFor)), ink: unionRects(tail.dots.map(boxFor)), original: tail.original } }) });
    for (const part of group) used.add(part);
  }
  return geometric;
}

function verticalTracks(parts, width, height, limit) {
  const turned = parts.map(part => ({ x: part.y, y: part.x, left: part.top, right: part.bottom,
    top: part.left, bottom: part.right, w: part.h, h: part.w, pixels: part.pixels, fill: part.fill }));
  return trackGeometry(turned, height, width, limit, { vertical: true }).map(({ box, score }) => ({
    box: rect(box.y, box.x, box.height, box.width), score, vertical: true,
  }));
}

const inkPolarity = mode => mode.endsWith("light") ? 1 : mode.endsWith("dark") ? -1 : 0;

function supportedTone(tones, width, box, background, polarity) {
  let contrast = 0;
  for (let y = box.y; y < box.y + box.height; y += 2) {
    for (let x = box.x; x < box.x + box.width; x += 2) {
      contrast += Math.max(0, polarity * (tones[y * width + x] - background) - 12);
    }
  }
  return contrast / (Math.ceil(box.width / 2) * Math.ceil(box.height / 2));
}

function trackShade(tones, width, height, ink, vertical) {
  const shades = [];
  if (vertical) {
    const left = Math.max(0, Math.floor(ink.x - ink.width * .16));
    const right = Math.min(width - 1, Math.ceil(ink.x + ink.width * 1.16));
    for (let y = ink.y; y < ink.y + ink.height; y += 6) shades.push(tones[y * width + left], tones[y * width + right]);
  } else {
    const top = Math.max(0, Math.floor(ink.y - ink.height * .16));
    const bottom = Math.min(height - 1, Math.ceil(ink.y + ink.height * 1.16));
    for (let x = ink.x; x < ink.x + ink.width; x += 6) shades.push(tones[top * width + x], tones[bottom * width + x]);
  }
  shades.sort((a, b) => a - b);
  return shades[Math.floor(shades.length / 2)];
}

export function findThinOutlineTracks(image, box, lineHeight) {
  const { width, height } = image;
  const radius = clamp(Math.round(lineHeight * .18), 3, 10);
  const mask = thinOutlineInk(image, radius, true).map(value => Number(value >= 125));
  const tones = pixelTones(image);
  const groups = trackGeometry(inkComponents(mask, width, height), width, height, lineHeight * 1.4);
  return groups.filter(({ box: ink }) => ink.y > 1 && ink.y + ink.height < height - 1 && ink.height >= lineHeight * .64)
    .map(({ box: ink, score, terminalDash }) => ({
      box: rect(box.x + ink.x, box.y + ink.y, ink.width, ink.height), mode: "outlined", radius, score, terminalDash,
      shade: trackShade(tones, width, height, ink, false),
    }));
}

export function mergeNarrationTracks(tracks, additions) {
  for (const track of additions) {
    const match = tracks.findIndex(other => Boolean(other.vertical) === Boolean(track.vertical)
      && overlapRatio(other.box, track.box) >= .73 && (track.vertical
        ? Math.abs(midX(other.box) - midX(track.box)) <= Math.min(other.box.width, track.box.width) * .45
        : Math.abs(midY(other.box) - midY(track.box)) <= Math.min(other.box.height, track.box.height) * .45));
    if (match < 0) {
      tracks.push(track);
      continue;
    }
    const other = tracks[match];
    if (Boolean(track.shortExclamation) !== Boolean(other.shortExclamation)) {
      const [short, regular] = track.shortExclamation ? [track, other] : [other, track];
      tracks[match] = regular.box.width <= short.box.width * 1.2 ? short : regular;
      continue;
    }
    if ((track.mode === "colored-rim-fill") !== (other.mode === "colored-rim-fill")) {
      const [fill, contour] = track.mode === "colored-rim-fill" ? [track, other] : [other, track];
      tracks[match] = sizeOf(fill.box) >= sizeOf(contour.box) * .67 ? fill : contour;
      continue;
    }
    if ((track.mode === "flat-color") !== (other.mode === "flat-color")) {
      const [fill, contrast] = track.mode === "flat-color" ? [track, other] : [other, track];
      // A translucent shadow can extend the apparent line well past its last glyph.
      const cleanerFill = fill.box.width >= contrast.box.width * .66 && fill.box.height >= contrast.box.height * .82
        && fill.score - FLAT_COLOR_BONUS >= contrast.score + 2;
      tracks[match] = cleanerFill || sizeOf(fill.box) >= sizeOf(contrast.box) * .77 ? fill : contrast;
      continue;
    }
    if ((track.mode === "dark-outline-fill") !== (other.mode === "dark-outline-fill")) {
      const [fill, contrast] = track.mode === "dark-outline-fill" ? [track, other] : [other, track];
      const completeOpacity = contrast.mode === "alpha" && sizeOf(contrast.box) >= sizeOf(fill.box) * .9;
      tracks[match] = completeOpacity || sizeOf(fill.box) < sizeOf(contrast.box) * .75 ? contrast : fill;
      continue;
    }
    if ((track.mode === "alpha") !== (other.mode === "alpha")) {
      const [opacity, contrast] = track.mode === "alpha" ? [track, other] : [other, track];
      // Prefer the complete shape when a tone pass sees only one color in that shape.
      if (sizeOf(opacity.box) >= sizeOf(contrast.box) * .76) {
        tracks[match] = opacity;
        continue;
      }
    }
    if ((track.mode === "local-contrast") !== (other.mode === "local-contrast")) {
      const [local, known] = track.mode === "local-contrast" ? [track, other] : [other, track];
      const measure = track.vertical ? "height" : "width";
      tracks[match] = local.box[measure] >= known.box[measure] * 1.15 ? local : known;
      continue;
    }
    const polarity = inkPolarity(track.mode);
    const opposing = polarity && polarity === -inkPolarity(other.mode);
    if (opposing && Math.abs(track.toneSupport - other.toneSupport) >= 12
      && Math.max(track.toneSupport, other.toneSupport) >= 16) {
      // Background around polarized strokes can itself have glyph-like gaps.
      // Compare the original tones before choosing between opposing masks.
      if (track.toneSupport > other.toneSupport) tracks[match] = track;
    } else if (track.score > other.score) tracks[match] = track;
  }
}

export function findNarrationTracks(image, box, pageWidth, { vertical = false, combineTonePasses = false } = {}) {
  const { width, height } = image;
  if ((width < 70 && !vertical) || width < 18 || height < 18) return [];
  const scaleX = box.width / width;
  const scaleY = box.height / height;
  const onPage = ink => rect(box.x + ink.x * scaleX, box.y + ink.y * scaleY, ink.width * scaleX, ink.height * scaleY);
  const radius = clamp(Math.round(pageWidth / scaleX * .010), 4, 11);
  const limit = clamp(pageWidth / scaleX * .073, 23, 79);
  const tones = pixelTones(image);
  const tracks = [];
  const localRadius = Math.round(radius * 1.5);
  const adaptive = adaptiveTones(image, localRadius, { includeLocalDark: combineTonePasses });
  const contrast = combineTonePasses ? contrastInkPair(tones, image, localRadius) : null;
  const transparent = hasTransparentBackdrop(image);
  const lightBackdrop = hasLightBackdrop(tones);
  const passes = ["outlined", ...(lightBackdrop ? ["inverse-outlined", "dark-outline-fill"] : []), "colored-rim-fill", "core-light",
    "dark", "light", "soft-dark", "soft-light", "color", "local-dark", "local-contrast", ...(transparent ? ["alpha"] : [])]
    .map(mode => ({ mode, inkColor: null }));
  for (const inkColor of flatColorPalette(image)) passes.push({ mode: "flat-color", inkColor });
  for (const { mode, inkColor } of passes) {
    const mask = mode === "alpha" ? opacityInk(image)
      : inkColor ? flatColorInk(image, inkColor)
      : mode === "dark-outline-fill" ? darkOutlineFill(tones, image)
      : mode === "colored-rim-fill" ? coloredRimFill(image, radius)
      : mode === "core-light" ? brightInkCore(tones, image, Math.max(6, radius * 3))
      : mode === "outlined" ? outlinedInk(tones, image, radius, false, contrast?.light ?? adaptive.light)
      : mode === "inverse-outlined" ? outlinedInk(tones, image, radius, true, contrast?.dark ?? adaptive.dark)
      : mode === "color" ? adaptiveColor(image, localRadius)
      : mode === "soft-dark" ? adaptive.dark
      : mode === "soft-light" ? adaptive.light
      : mode === "local-dark" ? adaptive.localDark ?? localDarkInk(image, localRadius)
      : mode === "local-contrast" ? narrationInk(image, radius, mode)
      : contrast?.[mode] ?? contrastInk(tones, image, localRadius, mode);
    const components = inkComponents(mask, width, height);
    const core = mode === "core-light";
    const letterLimit = core ? Math.min(190, limit * 3.1)
      : rimFillMode(mode) || inkColor ? limit * 2.2 : mode === "alpha" ? limit * 1.45 : limit;
    const groups = trackGeometry(components, width, height, letterLimit, {
      short: rimFillMode(mode) || core,
      findDots: mode === "colored-rim-fill",
    });
    if (vertical && !inkColor && mode !== "colored-rim-fill" && !core) groups.push(...verticalTracks(components, width, height, letterLimit));
    if (mode === "dark") {
      for (const ink of findEllipsisExclamations(components, height)) {
        if (trackShade(tones, width, height, ink, false) >= 210) groups.push({ box: ink, score: 8, shortExclamation: true });
      }
    }
    const additions = groups.filter(({ box }) => box.y > 1 && box.y + box.height < height - 1)
      .map(({ box: ink, score, terminalDash, vertical, shortExclamation, ellipses }) => {
        const shade = trackShade(tones, width, height, ink, vertical);
        const polarity = inkPolarity(mode);
        const toneSupport = polarity ? supportedTone(tones, width, ink, shade, polarity) : 0;
        const contrastingRim = (mode === "outlined" && shade < 153) || (mode === "inverse-outlined" && shade > 167);
        if (core && (shade > 144 || toneSupport < 23)) return null;
        const contrastBonus = inkColor ? FLAT_COLOR_BONUS : rimFillMode(mode) ? 10 : contrastingRim || core ? 8
          : mode === "dark" || mode === "light" ? 3 + Number(toneSupport >= 24) * 2
          : mode === "local-dark" ? -4 : -2;
        return { box: onPage(ink),
          mode, radius: radius * scaleY, shade, score: score + contrastBonus, toneSupport, terminalDash, vertical,
          ...(ellipses && { ellipses: { letters: onPage(ellipses.letters), ink: onPage(ellipses.ink), original: ellipses.original } }),
          ...(inkColor && { inkColor }), ...(shortExclamation && { shortExclamation }) };
      }).filter(Boolean);
    mergeNarrationTracks(tracks, additions);
  }
  return tracks;
}

function joinNarrationFragments(tracks) {
  // A gradient can leave opposite ends of the same line visible in different masks.
  const joined = [];
  for (const track of tracks) {
    const { box, mode, vertical } = track;
    const polarity = mode.endsWith("light") ? "light" : mode.endsWith("dark") ? "dark" : null;
    const otherIndex = vertical || !polarity ? -1 : joined.findIndex(other => {
      if (other.vertical || other.fragments || !other.mode.endsWith(polarity === "light" ? "dark" : "light")) return false;
      const minHeight = Math.min(box.height, other.box.height);
      const maxHeight = Math.max(box.height, other.box.height);
      const minWidth = Math.min(box.width, other.box.width);
      const maxWidth = Math.max(box.width, other.box.width);
      const overlap = Math.min(box.x + box.width, other.box.x + other.box.width) - Math.max(box.x, other.box.x);
      return minHeight >= maxHeight * .72 && Math.abs(midY(box) - midY(other.box)) <= minHeight * .29
        && overlap >= minWidth * .53 && box.width + other.box.width - overlap >= maxWidth * 1.14;
    });
    if (otherIndex < 0) joined.push(track);
    else {
      const other = joined[otherIndex];
      const best = track.score > other.score ? track : other;
      const rightmost = box.x + box.width > other.box.x + other.box.width ? track : other;
      joined[otherIndex] = { ...best, box: unionRects([box, other.box]), fragments: [other, track],
        radius: Math.max(other.radius, track.radius), terminalDash: rightmost.terminalDash };
    }
  }
  return joined;
}

export function slopedNarrationRegions(tracks, width, height) {
  const rows = tracks.filter(track => !track.vertical && !track.shortExclamation
    && track.box.height >= 10 && track.box.width >= track.box.height * 1.65)
    .sort((a, b) => b.score - a.score).slice(0, 140).sort((a, b) => a.box.x - b.box.x);
  const proposals = [];
  for (const [index, left] of rows.entries()) {
    for (let i = index + 1; i < rows.length; i += 1) {
      const right = rows[i];
      const a = left.box;
      const b = right.box;
      const gap = b.x - a.x - a.width;
      if (gap > a.height * .9) break;
      const thickness = Math.min(a.height, b.height);
      if (thickness < Math.max(a.height, b.height) * .60 || gap < -Math.min(a.width, b.width) * .42) continue;
      const separation = midX(b) - midX(a);
      if (separation < thickness * 1.3 || Math.abs(left.shade - right.shade) > 48) continue;
      const slope = (midY(b) - midY(a)) / separation;
      if (Math.abs(slope) < .075 || Math.abs(slope) > .31) continue;
      const box = unionRects([a, b]);
      if (box.width < Math.max(a.width, b.width) * 1.23 || box.width < box.height * 2.1) continue;
      const best = left.score > right.score ? left : right;
      proposals.push({ ...best, box, slope, thickness, fragments: undefined,
        terminalDash: b.x + b.width >= a.x + a.width ? right.terminalDash : left.terminalDash });
    }
  }
  const distinct = [];
  for (const track of proposals.sort((a, b) => b.box.width - a.box.width)) {
    if (distinct.some(other => overlapRatio(other.box, track.box) > .75
      && Math.abs(midY(other.box) - midY(track.box)) < track.thickness * .6)) continue;
    distinct.push(track);
    if (distinct.length === 10) break;
  }
  return distinct.map(track => ({ ...narrationRegions([track], width, height)[0], slope: track.slope,
    lineHeight: track.thickness }));
}

export function narrationRegions(tracks, width, height, { joinFragments = false } = {}) {
  const groups = [];
  const complete = joinFragments ? joinNarrationFragments(tracks) : tracks;
  const lines = [...complete.filter(track => !track.vertical).sort((a, b) => a.box.y - b.box.y),
    ...complete.filter(track => track.vertical).sort((a, b) => b.box.x - a.box.x)];
  for (const track of lines) {
    const { box } = track;
    const group = groups.findLast(items => {
      const previous = items.at(-1);
      if (track.shortExclamation || previous.shortExclamation || Boolean(track.vertical) !== Boolean(previous.vertical)) return false;
      const other = previous.box;
      const gap = track.vertical ? other.x - box.x - box.width : box.y - other.y - other.height;
      const thickness = track.vertical ? [box.width, other.width] : [box.height, other.height];
      const rowHeight = Math.max(...thickness);
      const length = track.vertical ? Math.min(box.height, other.height) : Math.min(box.width, other.width);
      const offset = track.vertical ? midY(box) - midY(other) : midX(box) - midX(other);
      const centered = !track.vertical && Math.min(...thickness) >= rowHeight * .78
        && Math.abs(offset) <= rowHeight * .35 && Math.abs(track.shade - previous.shade) <= 18
        && inkPolarity(track.mode) === inkPolarity(previous.mode);
      return gap >= -rowHeight * .16 && gap <= rowHeight * (centered ? 1.02 : .82) && Math.min(...thickness) >= rowHeight * .60
        && Math.abs(offset) <= Math.max(rowHeight * .96, length * .16);
    });
    if (group) group.push(track);
    else groups.push([track]);
  }
  return groups.map(tracks => {
    const lines = tracks.map(track => track.box);
    const vertical = tracks[0].vertical;
    const ink = unionRects(lines);
    const lineHeight = Math.max(...lines.map(box => vertical ? box.width : box.height));
    const bounds = padRect(ink, lineHeight * (vertical ? .47 : .65), lineHeight * (vertical ? .65 : .47), width, height);
    const shade = Math.round(tracks.reduce((total, track) => total + track.shade, 0) / tracks.length);
    return { narration: true, vertical, bounds, body: bounds, ink, tracks, lines, lineHeight, color: [shade, shade, shade, 255],
      outlineRadius: Math.max(...tracks.map(track => track.radius)), quality: tracks.length > 1 ? .87 : .72 };
  });
}
