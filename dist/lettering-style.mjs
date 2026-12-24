import { luminance } from "./ink-contrast.mjs";
import { rect } from "./model.mjs";
import { splitExclamationSuffix } from "./punctuation-ocr.mjs";
import { compareHangulStyles } from "./short-hangul.mjs";

function compactHandwriting(image, color, letter) {
  const suffix = splitExclamationSuffix(image, color, 1.72);
  const box = suffix?.glyph ?? rect(0, 0, image.width, image.height);
  if (box.width < box.height * .48 || box.width > box.height * 1.72) return false;
  const style = compareHangulStyles(image, box, color, letter);
  if (!style || style.handwritten < .785) return false;
  const advantage = style.handwritten - style.printed;
  const leans = suffix?.leans ?? [];
  const slantedMarks = leans.length > 0 && leans.every(lean => Math.abs(lean) >= .105 && Math.sign(lean) === Math.sign(leans[0]));
  // A slight incline occurs in typefaces too. Check it against the syllable's silhouette.
  return advantage >= .046 || slantedMarks && advantage >= (leans.length > 1 ? -.005 : .011);
}

function letterSpans({ width, height, data }, color) {
  const shade = luminance(...color);
  const top = new Int16Array(width).fill(height);
  const bottom = new Int16Array(width).fill(-1);
  for (let i = 0; i < width * height; i += 1) {
    const px = i * 4;
    if (data[px + 3] < 185 || shade - luminance(data[px], data[px + 1], data[px + 2]) < 25) continue;
    const x = i % width;
    const y = Math.floor(i / width);
    top[x] = Math.min(top[x], y);
    bottom[x] = Math.max(bottom[x], y);
  }
  const spans = [];
  const gap = Math.max(2, Math.ceil(height * .10));
  for (let x = 0; x < width; x += 1) {
    if (bottom[x] < top[x]) continue;
    const last = spans.at(-1);
    if (last && x - last.right <= gap) {
      last.right = x;
      last.top = Math.min(last.top, top[x]);
      last.bottom = Math.max(last.bottom, bottom[x]);
    } else {
      spans.push({ left: x, right: x, top: top[x], bottom: bottom[x] });
    }
  }
  return spans.map(span => rect(span.left, span.top, span.right - span.left + 1, span.bottom - span.top + 1))
    .filter(box => box.width >= height * .30 && box.width <= height * 1.50 && box.height >= Math.max(8, height * .23));
}

function irregularHandwriting(image, color, letters) {
  const glyphs = letterSpans(image, color);
  if (glyphs.length !== letters.length) return false;
  const matchesHandwriting = (box, index) => {
    const style = compareHangulStyles(image, box, color, letters[index]);
    return style && style.handwritten >= .80 && style.handwritten - style.printed >= .042;
  };
  if (glyphs.length === 2) return glyphs.every(matchesHandwriting);
  const end = glyphs.at(-1);
  const first = glyphs[0];
  const base = box => box.y + box.height;
  const middle = box => box.x + box.width / 2;
  const slope = (base(end) - base(first)) / (middle(end) - middle(first));
  const heights = glyphs.map(box => box.height);
  const variation = Math.max(...heights) - Math.min(...heights);
  const offset = Math.max(...glyphs.map(box => Math.abs(base(box) - base(first) - slope * (middle(box) - middle(first)))));
  if (variation < image.height * .12 || offset < image.height * .13) return false;
  if (variation >= image.height * .24 && offset >= image.height * .22) return true;
  return glyphs.some(matchesHandwriting);
}

export function hasHandwrittenLettering(source, balloon, readings) {
  if (!balloon?.closedContour || balloon.caption || balloon.narration || balloon.burst || Math.min(...balloon.color) < 195) return false;
  const context = source.getContext("2d");
  if (!context || context.isContextLost?.()) return false;
  return readings.some(reading => {
    if (reading.vertical) return false;
    const letters = reading.original.replace(/[^\p{L}\p{N}]/gu, "");
    if (!/^[\uac00-\ud7a3]{1,7}$/u.test(letters)) return false;
    const ink = readings.length === 1 && balloon.lines.length === 1 ? balloon.ink : reading.ink;
    const x = Math.max(0, Math.floor(ink.x));
    const y = Math.max(0, Math.floor(ink.y));
    const width = Math.min(source.width, Math.ceil(ink.x + ink.width)) - x;
    const height = Math.min(source.height, Math.ceil(ink.y + ink.height)) - y;
    if (height < 12 || height > 95 || width < 10 || width > height * Math.min(8, letters.length + 1.65)) return false;
    const image = context.getImageData(x, y, width, height);
    return letters.length === 1 ? compactHandwriting(image, balloon.color, letters)
      : irregularHandwriting(image, balloon.color, letters);
  });
}
