import { luminance } from "./ink-contrast.mjs";
import { inkComponents } from "./ink-components.mjs";
import { shortHangulPatterns, shortHangulSize as size } from "./short-hangul-data.mjs";

const mask = (1 << size) - 1;
const bytesPerGlyph = size * size / 8;
let templates;

function bitCount(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function describe(rows) {
  const softened = rows.map((row, y) => {
    const adjacent = row | (rows[y - 1] ?? 0) | (rows[y + 1] ?? 0);
    return (adjacent | (adjacent << 1) | (adjacent >>> 1)) & mask;
  });
  return { rows, softened, pixels: rows.reduce((sum, row) => sum + bitCount(row), 0) };
}

function loadTemplates() {
  return Object.entries(shortHangulPatterns).map(([letter, encoded]) => {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const patterns = [];
    for (let start = 0; start < bytes.length; start += bytesPerGlyph) {
      const rows = new Uint32Array(size);
      for (let pixel = 0; pixel < size * size; pixel += 1) {
        if (bytes[start + (pixel >>> 3)] & (1 << (pixel & 7))) {
          rows[Math.floor(pixel / size)] |= 1 << (pixel % size);
        }
      }
      patterns.push(describe(rows));
    }
    return { letter, patterns };
  });
}

function glyphPoints(image, box, background) {
  const shade = luminance(...background);
  const pixels = [];
  for (let y = 0; y < box.height; y += 1) {
    for (let x = 0; x < box.width; x += 1) {
      const i = ((box.y + y) * image.width + box.x + x) * 4;
      const ink = shade - luminance(image.data[i], image.data[i + 1], image.data[i + 2]);
      if (image.data[i + 3] >= 185 && ink >= 24) pixels.push({ x, y, ink });
    }
  }
  const maximum = pixels.reduce((darkest, point) => Math.max(darkest, point.ink), 0);
  return pixels.filter(point => point.ink >= Math.max(30, maximum * .40));
}

function normalizedShape(points, shear) {
  const sloped = points.map(({ x, y }) => ({ x: x + shear * y, y }));
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { x, y } of sloped) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const rows = new Uint32Array(size);
  const scaleX = size / (right - left + 1);
  const scaleY = size / (bottom - top + 1);
  for (const { x, y } of sloped) {
    const startX = Math.floor((x - left) * scaleX);
    const endX = Math.min(size - 1, Math.floor((x + .92 - left) * scaleX));
    const startY = Math.floor((y - top) * scaleY);
    const endY = Math.min(size - 1, Math.floor((y + .92 - top) * scaleY));
    const bits = ((1 << (endX - startX + 1)) - 1) << startX;
    for (let row = startY; row <= endY; row += 1) rows[row] |= bits;
  }
  return describe(rows);
}

function similarity(a, b) {
  let shared = 0;
  let close = 0;
  for (let y = 0; y < size; y += 1) {
    shared += bitCount(a.rows[y] & b.rows[y]);
    close += bitCount(a.rows[y] & b.softened[y]) + bitCount(b.rows[y] & a.softened[y]);
  }
  return (shared * .70 + close * .65) / (a.pixels + b.pixels);
}

const normalizedShapes = points => [0, .13, .25, -.13, -.25].map(shear => normalizedShape(points, shear));

export function compareHangulStyles(image, box, background, letter) {
  if (!Object.hasOwn(shortHangulPatterns, letter)) return null;
  const points = glyphPoints(image, box, background);
  if (points.length < 14) return null;
  templates ??= loadTemplates();
  const { patterns } = templates.find(template => template.letter === letter);
  const shapes = normalizedShapes(points);
  const scores = patterns.map(pattern => Math.max(...shapes.map(shape => similarity(shape, pattern))));
  // The data lists three handwritten faces, then two printed faces.
  return { handwritten: Math.max(...scores.slice(0, 3)), printed: Math.max(...scores.slice(3)) };
}

function hasFinalGiyeok(parts, { width, height }) {
  const lower = parts.filter(part => part.top > height * .54);
  if (lower.length !== 1) return false;
  const part = lower[0];
  // A detached ㄱ has a broad upper stroke and a downstroke on its right.
  return part.bottom >= height * .86 && part.w >= width * .23 && part.h >= height * .17
    && part.upperWidth >= part.w * .80 && part.lowerWidth <= part.w * .60
    && part.lowerX - part.upperX >= part.w * .07;
}

function detachedVowel(strokes, parts, { width, height }) {
  const stems = parts.filter(part => part.left >= width * .41 && part.right >= width * .77
    && part.top <= height * .3 && part.h >= height * .44 && part.h <= height * .88 && part.w <= part.h * .65);
  if (stems.length !== 1) return -1;
  const stem = stems[0];
  const rows = Array.from({ length: stem.h }, (_, y) => {
    const offset = (stem.top + y) * width;
    let right = stem.right;
    while (right > stem.left && !strokes[offset + right]) right -= 1;
    let left = right;
    while (left > stem.left && strokes[offset + left - 1]) left -= 1;
    return { left, right };
  });
  const average = (from, to, edge) => {
    const samples = rows.slice(Math.floor(stem.h * from), Math.ceil(stem.h * to));
    return samples.reduce((sum, row) => sum + row[edge], 0) / samples.length;
  };
  const countBars = (edge, direction) => {
    const top = average(.06, .24, edge);
    const bottom = average(.78, .96, edge);
    const threshold = Math.max(2, stem.h * .085);
    let bars = 0;
    let run = 0;
    for (let y = Math.floor(stem.h * .24); y < stem.h * .79; y += 1) {
      const shaft = top + (bottom - top) * (y / stem.h - .15) / .72;
      if (direction * (rows[y][edge] - shaft) >= threshold) run += 1;
      else {
        if (run >= 2) bars += 1;
        run = 0;
      }
    }
    return bars + Number(run >= 2);
  };
  const left = countBars("left", -1);
  const right = countBars("right", 1);
  if (!right && (left === 1 || left === 2)) return left === 1 ? 4 : 6; // ㅓ, ㅕ
  if (!left && (right === 1 || right === 2)) return right === 1 ? 0 : 2; // ㅏ, ㅑ
  return -1;
}

export function rankShortHangul(image, box, background, { measureVowel = false } = {}) {
  const points = glyphPoints(image, box, background);
  if (points.length < 14 || points.length > box.width * box.height * .80) return [];
  const shapes = normalizedShapes(points);
  const strokes = new Uint8Array(box.width * box.height);
  for (const { x, y } of points) strokes[y * box.width + x] = 1;
  const parts = inkComponents(measureVowel ? strokes.slice() : strokes, box.width, box.height);
  const giyeok = hasFinalGiyeok(parts, box);
  const vowel = measureVowel ? detachedVowel(strokes, parts, box) : -1;
  templates ??= loadTemplates();
  return templates.map(({ letter, patterns }) => {
    const index = letter.charCodeAt(0) - 0xac00;
    return {
      letter,
      score: Math.max(...patterns.flatMap(pattern => shapes.map(shape => similarity(shape, pattern)))),
      finalMatch: giyeok && index % 28 === 1,
      vowelMatch: vowel === Math.floor(index / 28) % 21,
    };
  }).sort((a, b) => b.score - a.score);
}
