import { overlapRatio, rect, unionRects } from "./model.mjs";

const strokeText = /^[.\-–—−_·•。ㅡㅇㅁㅂ]$/u;
export const stroke = line => line.source !== "layer" && line.confidence !== null && strokeText.test(line.original.trim());

// The holes in a bold Hangul glyph can look like separate closed balloons.
// Only suppress a tiny mark contained in confirmed print, never a neighboring
// caption, an editable text layer, or a mark with its own larger balloon.
export function isInnerStroke(fragment, word) {
  if (!stroke(fragment)) return false;
  const mark = fragment.ink;
  const body = fragment.balloon?.bounds ?? fragment.box ?? mark;
  return mark.height <= word.height * .38 && mark.width <= word.height * .8
    && body.height < word.height * .75 && body.width < word.width * .65
    && overlapRatio(mark, word) >= .95 && overlapRatio(body, word) >= .85;
}

// Two flat marks above one another can be the two counters of a single
// glyph. This is only a hint to re-read the surrounding pixels. Do not
// merge anything until the recognizer has found a word containing both.
export function strokeHints(lines, tile, sx, sy) {
  const marks = lines.filter(line => stroke(line) && line.ink.width >= 8
    && line.ink.width >= line.ink.height * 2 && overlapRatio(line.ink, tile) >= .99)
    .sort((a, b) => a.ink.y - b.ink.y);
  const hints = [];
  for (let i = 0; i < marks.length && hints.length < 8; i++) {
    const a = marks[i].ink;
    for (let j = i + 1; j < marks.length; j++) {
      const b = marks[j].ink;
      const dy = b.y - a.y + (b.height - a.height) / 2;
      if (dy > a.width * 2.6) break;
      if (dy < Math.max(a.width, b.width) * .7 || dy > b.width * 2.6
        || Math.abs(a.x - b.x + (a.width - b.width) / 2) > dy * .45) continue;
      const pair = unionRects([a,b]);
      const search = rect(pair.x - dy * 3.5, pair.y - dy, pair.width + dy * 7, pair.height + dy * 2);
      if (!isInnerStroke(marks[i], search) || !isInnerStroke(marks[j], search)) continue;
      hints.push(rect((pair.x - tile.x) * sx, (pair.y - tile.y) * sy, pair.width * sx, pair.height * sy));
      break;
    }
  }
  return hints;
}
