import { colorDifference, luminance } from "./ink-contrast.mjs";
import { inkComponents } from "./ink-components.mjs";
import { rect } from "./model.mjs";

function edgeColor({ width, height, data }) {
  const values = [];
  const value = index => luminance(data[index * 4], data[index * 4 + 1], data[index * 4 + 2]);
  for (let x = 0; x < width; x += 2) values.push(value(x), value((height - 1) * width + x));
  for (let y = 1; y < height - 1; y += 2) values.push(value(y * width), value(y * width + width - 1));
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length * .85)] - values[Math.floor(values.length * .15)] <= 22
    ? values[Math.floor(values.length / 2)] : null;
}

function componentsIn({ data, width, height }, background) {
  const marks = new Uint8Array(width * height);
  let dark = 0;
  let light = 0;
  const color = Array.isArray(background) ? background : null;
  const shade = color ? luminance(...color) : background;
  for (let i = 0; i < marks.length; i += 1) {
    const offset = i * 4;
    if (data[offset + 3] < 185) continue;
    const red = data[offset];
    const green = data[offset + 1];
    const blue = data[offset + 2];
    const difference = luminance(red, green, blue) - shade;
    if (difference <= -38) {
      marks[i] = 1;
      dark += 1;
    } else if (difference >= 38) {
      marks[i] = 2;
      light += 1;
    } else if (color && colorDifference(red, green, blue, color) >= 38) marks[i] = 3;
  }
  if (Math.min(dark, light) > Math.max(dark, light) * .28) return [];
  const polarity = dark >= light ? 1 : 2;
  for (let i = 0; i < marks.length; i += 1) marks[i] = Number(marks[i] === polarity || marks[i] === 3);
  return inkComponents(marks, width, height);
}

const isDot = ({ w, h, fill }) => w >= 2 && h >= 2 && w >= .65 * h && w <= 1.5 * h && fill >= .58;

// A word detector can include the final dot in its box but omit it from the
// transcription. Only restore a detached, baseline-sized dot on a flat fill.
export function hasFinalPeriod(image) {
  const shade = edgeColor(image);
  if (shade == null) return false;
  const parts = componentsIn(image, shade).sort((a, b) => b.right - a.right);
  const [dot, last] = parts;
  if (!last || !isDot(dot) || dot.left <= last.right + 1 || dot.right >= image.width - 1) return false;
  const letters = parts.slice(1);
  const bottom = Math.max(...letters.map(part => part.bottom));
  const height = bottom - Math.min(...letters.map(part => part.top)) + 1;
  return dot.h <= height * .26 && dot.h >= height * .065 && dot.left - last.right <= height * .48
    && Math.abs(dot.bottom - bottom) <= height * .16 && dot.x > image.width * .7;
}
const isComma = part => part.w >= 3 && part.h >= 4 && part.h >= 1.13 * part.w && part.h <= 3 * part.w
  && part.fill >= .42 && part.fill < .93 && part.upperWidth >= .74 * part.w
  && Math.min(part.middleWidth, part.lowerWidth) <= .78 * part.upperWidth && part.upperX - part.lowerX >= .12 * part.w;

function isExclamation(stroke, dot, slanted = false) {
  const gap = dot.top - stroke.bottom - 1;
  if (gap < 1 || gap > dot.h * 2.2 + 1 || stroke.h < dot.h * 2 || stroke.h > dot.h * 12) return false;
  if (Math.abs(stroke.lowerX - dot.x) <= Math.max(1, dot.w * .64) && stroke.h >= stroke.w * 2.15
    && stroke.fill >= .55 && stroke.w >= .5 * dot.w && stroke.w <= 2 * dot.w) return true;
  if (!slanted) return false;
  // A cursive shaft occupies a much wider bounding rectangle than its strokes.
  const lean = stroke.lowerX - stroke.upperX;
  const weight = stroke.pixels / stroke.h;
  const dotCenter = stroke.lowerX + lean * (.32 + gap / stroke.h);
  const correctedWidth = Math.max(weight, stroke.w - Math.abs(lean) * 1.45);
  return Math.abs(lean) >= .65 && Math.abs(lean) <= stroke.h * .30
    && stroke.h >= correctedWidth * 2.25 && weight >= .36 * dot.w && weight <= 1.55 * dot.w
    && weight >= correctedWidth * .54
    && Math.abs(dotCenter - dot.x) <= Math.max(1.5, dot.w * .62);
}

function markAboveDot(stroke, dot) {
  if (isExclamation(stroke, dot)) return "!";
  const gap = dot.top - stroke.bottom - 1;
  if (gap < 1 || gap > dot.h * 2.2 + 1 || Math.abs(stroke.lowerX - dot.x) > Math.max(1, dot.w * .64)
    || stroke.h < dot.h * 2 || stroke.h > dot.h * 12) return "";
  if (stroke.w >= dot.w * 1.65 && stroke.h >= stroke.w * .78 && stroke.h < stroke.w * 2.45
    && stroke.fill >= .26 && stroke.fill <= .77 && stroke.upperWidth >= .78 * stroke.w
    && stroke.lowerWidth <= .62 * stroke.w) return "?";
  return "";
}

function dotsText(dots, allowShort) {
  if (dots.length < (allowShort ? 1 : 3)) return "";
  if (dots.length === 1) return dots[0].w >= 3 && dots[0].h >= 3 && dots[0].pixels >= 7 ? "." : "";
  dots.sort((a, b) => a.x - b.x);
  const first = dots[0];
  const second = dots[1];
  if (dots.length === 2 && Math.abs(first.x - second.x) <= first.w * .4) {
    const gap = Math.abs(first.y - second.y);
    return gap >= first.h * 1.35 && gap <= first.h * 4 && Math.abs(first.h - second.h) <= 1 ? ":" : "";
  }
  const pitch = (dots.at(-1).x - first.x) / (dots.length - 1);
  if (pitch < first.w * 1.3 || pitch > first.w * 4.5) return "";
  const even = dots.every((dot, index) => Math.abs(dot.y - first.y) <= Math.max(1, first.h * .55)
    && Math.abs(dot.w - first.w) <= Math.max(1, first.w * .4) && Math.abs(dot.h - first.h) <= Math.max(1, first.h * .4)
    && (!index || Math.abs(dot.x - dots[index - 1].x - pitch) <= pitch * .38));
  return even ? ".".repeat(dots.length) : "";
}

export function trailingEllipses(parts, height) {
  const sorted = parts.filter(part => part.pixels >= 5).sort((a, b) => a.left - b.left);
  const first = sorted.findLastIndex(part => !isDot(part) || part.h > height * .25) + 1;
  const words = sorted.slice(0, first);
  const dots = sorted.slice(first);
  if (!words.length || dots.length < 3 || dots.length > 12) return null;
  const end = Math.max(...words.map(part => part.right));
  const gap = dots[0].left - end;
  if (gap < 1 || gap > height * .56) return null;
  const last = dots.at(-1);
  const lowerPeriod = last.y - dots[0].y > dots[0].h * .55 && last.y - dots[0].y <= height * .47
    && last.left - dots.at(-2).right <= height * .34;
  const horizontal = lowerPeriod ? dots.slice(0, -1) : dots;
  const marks = dotsText(horizontal, false);
  return marks ? { words, dots, original: marks.replaceAll("...", "…") + (lowerPeriod ? "." : "") } : null;
}

function splitExclamationParts(parts, maximumGlyphAspect = 1.55) {
  if (parts.length < 3 || parts.length > 20) return null;
  const bounds = items => {
    const left = Math.min(...items.map(part => part.left));
    const top = Math.min(...items.map(part => part.top));
    return rect(left, top, Math.max(...items.map(part => part.right)) - left + 1,
      Math.max(...items.map(part => part.bottom)) - top + 1);
  };
  const allInk = bounds(parts);
  const marks = [];
  while (marks.length < 3 && parts.length > 2) {
    const end = Math.max(...parts.map(part => part.right));
    const dots = parts.filter(part => part.w >= 2 && part.h >= 2 && part.w >= part.h * .55 && part.w <= part.h * 1.5 && part.fill >= .53);
    const stroke = parts.slice().sort((a, b) => b.right - a.right).find(stroke =>
      dots.some(dot => Math.max(stroke.right, dot.right) === end && isExclamation(stroke, dot, true)));
    if (!stroke) break;
    const dot = dots.find(dot => Math.max(stroke.right, dot.right) === end && isExclamation(stroke, dot, true));
    marks.push({ ...bounds([stroke, dot]), lean: (stroke.upperX - stroke.lowerX) / stroke.h });
    parts = parts.filter(part => part !== stroke && part !== dot);
  }
  if (!marks.length || !parts.length) return null;
  const firstMark = marks.at(-1);
  let suffix = "!".repeat(marks.length);
  let suffixStart = firstMark.x;
  if (parts.length >= 4) {
    const sorted = parts.slice().sort((a, b) => a.left - b.left);
    const dots = sorted.slice(-3);
    const gap = firstMark.x - dots.at(-1).right - 1;
    if (gap >= 0 && gap <= firstMark.height * .55
      && dots.every(dot => isDot(dot) && dot.h <= firstMark.height * .28
        && dot.y >= firstMark.y + firstMark.height * .27 && dot.y <= firstMark.y + firstMark.height)
      && dotsText(dots, false) === "...") {
      suffix = "…" + suffix;
      suffixStart = dots[0].left;
      parts = sorted.slice(0, -3);
    }
  }
  const glyph = bounds(parts);
  const prefixEnd = glyph.x + glyph.width;
  if (glyph.height < 9 || glyph.width < glyph.height * .37 || glyph.width > glyph.height * maximumGlyphAspect
    || glyph.height < firstMark.height * .57 || prefixEnd > suffixStart + (suffix.startsWith("…") ? 0 : firstMark.width * .26)
    || suffixStart - prefixEnd > glyph.height * (suffix.startsWith("…") ? .9 : .62)
    || marks.some(mark => Math.abs(mark.height - firstMark.height) > firstMark.height * .28
      || Math.abs(mark.y - firstMark.y) > firstMark.height * .28)) return null;
  return { glyph, ink: allInk, original: suffix, leans: marks.map(mark => mark.lean) };
}

export function splitExclamationSuffix(image, background, maximumGlyphAspect) {
  return splitExclamationParts(componentsIn(image, background), maximumGlyphAspect);
}

export function findEllipsisExclamations(parts, height) {
  const dots = parts.filter(isDot);
  if (dots.length < 4) return [];
  const step = 16;
  const byRow = components => {
    const rows = Array.from({ length: Math.ceil(height / step) }, () => []);
    for (const part of components) rows[Math.floor(part.y / step)].push(part);
    return rows;
  };
  const rows = byRow(parts);
  const dotRows = byRow(dots);
  const near = (bins, top, bottom) => bins.slice(Math.max(0, Math.floor(top / step)), Math.floor(bottom / step) + 1).flat();
  const found = [];
  for (const stroke of parts) {
    if (stroke.h < 9 || stroke.h > 88 || stroke.w > stroke.h * .62 || stroke.fill < .31) continue;
    const dot = near(dotRows, stroke.bottom, stroke.bottom + stroke.h * .93).find(candidate => isExclamation(stroke, candidate, true));
    if (!dot) continue;
    const span = dot.bottom - stroke.top + 1;
    const top = stroke.top - span * .41;
    const bottom = dot.bottom + span * .42;
    const left = stroke.right - span * 3.7;
    const right = stroke.right + span * .5;
    const line = near(rows, top, bottom).filter(part => part.top >= top && part.bottom <= bottom
      && part.left >= left && part.right <= right);
    const suffix = splitExclamationParts(line);
    if (suffix?.original.startsWith("…")) found.push(suffix.ink);
  }
  return found;
}

export function recognizePunctuation(image, background = edgeColor(image), allowShort = false) {
  if (background == null) return null;
  const parts = componentsIn(image, background);
  if (!parts.length || parts.length > 26) return null;
  const strokes = parts.filter(part => !isDot(part) || isComma(part));
  const dots = parts.filter(part => !strokes.includes(part));
  const marks = [];
  for (const stroke of strokes) {
    const comma = isComma(stroke);
    const pairs = dots.map(dot => {
      const gap = stroke.top - dot.bottom - 1;
      if (comma && gap >= 1 && gap <= dot.h * 2.2 && Math.abs(stroke.upperX - dot.x) <= dot.w * .45) return ";";
      return markAboveDot(stroke, dot);
    });
    const index = pairs.findIndex(Boolean);
    if (index >= 0) {
      marks.push({ x: dots[index].x, text: pairs[index] });
      dots.splice(index, 1);
    } else if (allowShort && comma) {
      marks.push({ x: stroke.x, text: "," });
    } else if (allowShort && stroke.h >= 2 && stroke.w >= stroke.h * 3.4 && stroke.fill >= .72) {
      marks.push({ x: stroke.x, text: stroke.w >= stroke.h * 6 ? "—" : "-" });
    } else return null;
  }
  const runs = [];
  for (const dot of dots.sort((a, b) => a.x - b.x)) {
    const run = runs.at(-1);
    if (!run || marks.some(mark => mark.x > run.at(-1).x && mark.x < dot.x)) runs.push([dot]);
    else run.push(dot);
  }
  for (const run of runs) {
    const text = dotsText(run, allowShort);
    if (!text) return null;
    marks.push({ x: run[0].x, text });
  }

  const left = Math.min(...parts.map(part => part.left));
  const right = Math.max(...parts.map(part => part.right));
  const top = Math.min(...parts.map(part => part.top));
  const bottom = Math.max(...parts.map(part => part.bottom));
  return { text: marks.sort((a, b) => a.x - b.x).map(mark => mark.text).join(""), box: rect(left, top, right - left + 1, bottom - top + 1) };
}
