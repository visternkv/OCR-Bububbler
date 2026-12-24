import { inBalloon } from "./balloons.mjs";
import { verticalPosition } from "./character-style.mjs";
import { clamp, punctuationText, rect } from "./model.mjs";

export const BLOCK_SHAPES = { square: "Квадратная", hex: "Шестиугольная" };
export const LETTERING_BLOCK_SHAPE = "hex";
export const BALLOON_COVERAGE_TARGET = .60;
export const HEX_CORNER = .20;
const breakableSpace = /[^\S\u00a0\u202f]+/u;
const joinsNext = /^(?:а|без|в|во|до|за|и|из|к|как|ко|на|над|не|ни|но|о|об|от|по|под|при|про|с|со|у|что|я)$/iu;
const joinsPrevious = /^(?:бы|б|же|ж|ли|ль)[.,!?…:;]?$/iu;
const contours = new WeakMap();

export function balloonCoverageCost(coverage) {
  const delta = coverage - BALLOON_COVERAGE_TARGET;
  return Math.abs(delta) + Math.max(0, delta) * 2;
}

export function hexagonPoints(box) {
  const { x, y, width, height } = box;
  const cut = width * HEX_CORNER;
  return [[x + cut, y], [x + width - cut, y], [x + width, y + height / 2],
    [x + width - cut, y + height], [x + cut, y + height], [x, y + height / 2]];
}

export function widthWithOverhang(context, line) {
  const { width, actualBoundingBoxLeft = 0, actualBoundingBoxRight = width } = context.measureText(line);
  return width + 2 * Math.max(0, actualBoundingBoxLeft, actualBoundingBoxRight - width);
}

export function wrapText(context, text, maxWidth, widthOf = line => context.measureText(line).width, splitWords = true) {
  const lines = [];
  // Pass the original UTF-16 offset along with each candidate. Repeated words
  // can have different weights, and wrapping collapses whitespace.
  let base = 0;
  for (const paragraph of text.split("\n")) {
    let line = "";
    let offset = 0, start = base;
    for (const word of paragraph.trim().split(breakableSpace)) {
      const index = paragraph.indexOf(word, offset);
      offset = index + word.length;
      if (!line) start = base + index;
      const next = line ? line + " " + word : word;
      if (widthOf(next, start) <= maxWidth) {
        line = next;
        continue;
      }
      if (line) {
        lines.push(line);
        start = base + index;
        if (widthOf(word, start) <= maxWidth) {
          line = word;
          continue;
        }
      }
      if (!splitWords) return null;
      line = "";
      // Keep trailing punctuation with its letter even in a very narrow bubble.
      for (const match of word.matchAll(/.[.,!?…:;»”)\]}]*/gu)) {
        const part = match[0];
        if (line && widthOf(line + part, start) > maxWidth) {
          lines.push(line);
          line = "";
          start = base + index + match.index;
        }
        line += part;
      }
    }
    lines.push(line);
    base += paragraph.length + 1;
  }
  return lines;
}

function wordsWithBreaks(paragraph) {
  const words = paragraph.trim().split(breakableSpace);
  return words.flatMap(word => {
    const parts = word.split(/(?<=[-‐])(?=.)/u);
    return parts.map((text, index) => ({ text, before: index ? "" : " ", hyphen: index < parts.length - 1 }));
  });
}

function makeTokens(paragraphs, widthOf, maximum) {
  return paragraphs.flatMap(paragraph => {
    const tokens = wordsWithBreaks(paragraph).flatMap(word => {
      if (widthOf(word.text) <= maximum || word.text.length <= 1) return [word];
      const fragments = [];
      let part = "";
      for (const letter of word.text) {
        if (part && widthOf(part + letter) > maximum) {
          fragments.push({ text: part, before: fragments.length ? "" : word.before, hyphen: true });
          part = "";
        }
        part += letter;
      }
      fragments.push({ ...word, text: part, before: fragments.length ? "" : word.before });
      return fragments;
    });
    tokens.at(-1).end = true;
    return tokens;
  });
}

export function letteringContour(spot) {
  const { box, balloon } = spot;
  if (spot.layoutBox || spot.placement || !balloon?.rows) return null;
  return spot.customBox && !inBalloon(balloon, box.x + box.width / 2, box.y + box.height / 2) ? null : balloon;
}

function contourRows(balloon) {
  if (contours.has(balloon)) return contours.get(balloon);
  const { left, right, mask } = balloon.rows;
  let area = 0;
  let fullArea = 0;
  let weightedX = 0;
  let weightedY = 0;
  const rows = Array.from(left, (start, row) => {
    const spans = [];
    const y = balloon.rowTop + (row + .5) * balloon.scaleY;
    const inBody = y >= balloon.body.y && y < balloon.body.y + balloon.body.height;
    let first = start;
    for (let x = start; x <= right[row]; x += 1) {
      if (mask?.[row * balloon.gridWidth + x - balloon.gridLeft] !== 2) continue;
      if (x > first) spans.push([first, x]);
      first = x + 1;
    }
    if (first <= right[row]) spans.push([first, right[row] + 1]);
    for (const [low, high] of spans) {
      const width = high - low;
      fullArea += width;
      if (!inBody) continue;
      area += width;
      weightedX += (balloon.originX + (low + high) / 2 * balloon.scaleX) * width;
      weightedY += y * width;
    }
    return spans.map(([low, high]) => [
      balloon.originX + low * balloon.scaleX,
      balloon.originX + high * balloon.scaleX,
    ]);
  });
  const contour = { rows, area: area * balloon.scaleX * balloon.scaleY, fullArea: fullArea * balloon.scaleX * balloon.scaleY,
    centerX: weightedX / area, centerY: weightedY / area, guides: new Map() };
  contours.set(balloon, contour);
  return contour;
}

function centerOfWideChords(chords) {
  if (!chords.length) return null;
  // Use the broad interior chords so the narrow tips contribute less.
  const widths = chords.map(([start, end]) => end - start).sort((a, b) => a - b);
  const threshold = widths[Math.floor(widths.length * .8)] * .72;
  const centers = chords.filter(([start, end]) => end - start >= threshold)
    .map(([start, end]) => (start + end) / 2).sort((a, b) => a - b);
  return (centers[Math.floor((centers.length - 1) / 2)] + centers[Math.floor(centers.length / 2)]) / 2;
}

function centerFromOppositeEdges(balloon, rows, x, y) {
  const { bounds, gridWidth, rowTop, scaleX, scaleY } = balloon;
  const edges = rows.map(row => row.length
    ? [row[0][0], row.at(-1)[1]].map(edge => Math.round((edge - bounds.x) / scaleX)) : null);
  const votes = new Uint32Array(2 * gridWidth + 1);
  const seedX = Math.round(2 * (x - bounds.x) / scaleX);
  const seedY = Math.round(2 * (y - rowTop) / scaleY - 1);
  const reachX = Math.ceil(gridWidth * .40);
  const reachY = Math.ceil(rows.length * .36);
  const firstX = Math.max(0, seedX - reachX);
  const lastX = Math.min(votes.length - 1, seedX + reachX);
  const firstY = Math.max(0, seedY - reachY);
  const lastY = Math.min(2 * (rows.length - 1), seedY + reachY);

  function match(rowSum, from = firstX, to = lastX) {
    votes.fill(0);
    const integerSum = Math.floor(rowSum);
    const betweenRows = rowSum !== integerSum;
    // Each pair of reflected rows suggests a center halfway between its opposite edges.
    const start = Math.max(0, integerSum - rows.length + 1 + Number(betweenRows));
    for (let row = start; row <= Math.min(integerSum, rows.length - 1); row += 1) {
      const edge = edges[row];
      const opposite = edges[integerSum - row];
      if (!edge || !opposite) continue;
      const next = betweenRows ? edges[integerSum - row + 1] : opposite;
      if (next) votes[edge[0] + Math.round((opposite[1] + next[1]) / 2)] += 1;
    }
    let column = from;
    let score = -1;
    for (let candidate = from; candidate <= to; candidate += 1) {
      // Neighboring bins absorb edge rounding in the raster contour.
      const agreement = 3 * votes[candidate] + 2 * ((votes[candidate - 1] ?? 0) + (votes[candidate + 1] ?? 0))
        + (votes[candidate - 2] ?? 0) + (votes[candidate + 2] ?? 0);
      if (agreement > score || agreement === score && Math.abs(candidate - seedX) < Math.abs(column - seedX)) {
        column = candidate;
        score = agreement;
      }
    }
    return { column, rowSum, confidence: score / (3 * rows.length) };
  }

  const seed = match(seedY, seedX, seedX);
  if (seed.confidence >= .88) return [x, y];
  let best = match(seedY);
  const step = Math.max(1, Math.floor(reachY / 96));
  function consider(rowSum) {
    const candidate = match(rowSum);
    if (candidate.confidence > best.confidence || candidate.confidence === best.confidence
      && Math.abs(rowSum - seedY) < Math.abs(best.rowSum - seedY)) best = candidate;
  }
  for (let rowSum = firstY; rowSum <= lastY; rowSum += step) {
    consider(rowSum);
    if (rowSum < lastY) consider(rowSum + .5);
  }
  if (step > 1) {
    const start = Math.max(firstY, best.rowSum - step + 1);
    const end = Math.min(lastY, best.rowSum + step - 1);
    for (let rowSum = start; rowSum <= end; rowSum += .5) consider(rowSum);
  }
  // Keep the chord estimate unless enough opposite edges support a better center.
  if (best.confidence < Math.max(.40, seed.confidence + .05)) return [x, y];
  return [bounds.x + best.column * scaleX / 2, rowTop + (best.rowSum + 1) * scaleY / 2];
}

function centeredBalloonBody(balloon, contour) {
  if (!balloon.closedContour || balloon.burst || balloon.enclosingBounds || balloon.parts?.length) return null;
  const { rows } = contour;
  const { bounds, rowTop, scaleY } = balloon;
  const horizontal = rows.filter(row => row.length === 1).map(row => row[0]);
  if (horizontal.length < rows.length * .8) return null;
  const columns = Math.min(65, Math.ceil(bounds.width / balloon.scaleX));
  const vertical = [];
  for (let column = 0; column < columns; column += 1) {
    const x = bounds.x + (column + .5) * bounds.width / columns;
    const crosses = row => row.some(([left, right]) => x >= left && x < right);
    const first = rows.findIndex(crosses);
    if (first >= 0) vertical.push([rowTop + first * scaleY, rowTop + (rows.findLastIndex(crosses) + 1) * scaleY]);
  }
  const seedX = centerOfWideChords(horizontal);
  const seedY = centerOfWideChords(vertical);
  if (seedX == null || seedY == null) return null;
  const [x, y] = centerFromOppositeEdges(balloon, rows, seedX, seedY);
  const radiusX = Math.min(x - bounds.x, bounds.x + bounds.width - x);
  const radiusY = Math.min(y - bounds.y, bounds.y + bounds.height - y);
  if (radiusX < 8 || radiusY < 8) return null;
  // Opposite row pairs also preserve tilted bodies while excluding unmatched tails.
  const rowSum = Math.round(2 * (y - rowTop) / scaleY - 1);
  let area = 0;
  for (let row = 0; row < rows.length; row += 1) {
    const reflected = rows[rowSum - row];
    if (!reflected) continue;
    for (const [left, right] of rows[row]) for (const [otherLeft, otherRight] of reflected) {
      area += Math.max(0, Math.min(right, 2 * x - otherLeft) - Math.max(left, 2 * x - otherRight)) * scaleY;
    }
  }
  if (area < contour.fullArea * .68) return null;
  return { box: rect(x - radiusX, y - radiusY, radiusX * 2, radiusY * 2), area, x, y };
}

function guideWidth(balloon, contour, centerX, top, height, corner, padding) {
  const first = Math.floor((top - balloon.rowTop) / balloon.scaleY);
  const last = Math.ceil((top + height - balloon.rowTop) / balloon.scaleY);
  if (first < 0 || last > contour.rows.length) return 0;
  let width = Infinity;
  const middle = top + height / 2;
  for (let row = first; row < last; row += 1) {
    const intervals = contour.rows[row];
    const span = intervals.find(([left, right]) => centerX > left + padding && centerX < right - padding);
    if (!span) return 0;
    const rowTop = balloon.rowTop + row * balloon.scaleY;
    const nearest = clamp(middle, rowTop, rowTop + balloon.scaleY);
    const profile = 1 - 4 * corner * Math.min(.5, Math.abs(nearest - middle) / height);
    width = Math.min(width, 2 * (Math.min(centerX - span[0], span[1] - centerX) - padding) / profile);
  }
  return width;
}

function findBalloonGuide(balloon, contour, shape) {
  if (contour.centeredBody === undefined) contour.centeredBody = centeredBalloonBody(balloon, contour);
  const core = contour.centeredBody;
  const body = core?.box ?? balloon.body;
  const area = core?.area ?? contour.area;
  const centerX = core?.x ?? contour.centerX;
  const centerY = core?.y ?? contour.centerY;
  if (!area) return null;
  const corner = shape === "hex" ? HEX_CORNER : 0;
  const padding = Math.max(2, Math.min(body.width, body.height) * .024);
  const target = area * BALLOON_COVERAGE_TARGET;
  const offsets = core ? [0] : [0, -.055, .055, -.12, .12];
  let best = null;
  for (const weight of [.52, .62, .70, .77, .84, .90, .95]) {
    const height = body.height * weight;
    for (const y of offsets) {
      const top = centerY + y * body.height - height / 2;
      if (top < body.y || top + height > body.y + body.height) continue;
      for (const x of offsets) {
        const mid = centerX + x * body.width;
        const max = guideWidth(balloon, contour, mid, top, height, corner, padding);
        const width = Math.min(max, target / (height * (1 - corner)));
        if (width <= padding * 2) continue;
        const coverage = width * height * (1 - corner) / area;
        const aspect = Math.log((width / height) / (body.width / body.height));
        const score = 2.4 * (BALLOON_COVERAGE_TARGET - coverage) + .17 * Math.abs(aspect) + .85 * Math.hypot(x, y);
        if (!best || score < best.score) {
          best = { box: rect(mid - width / 2, top, width, height), area, coverage, score, centered: Boolean(core) };
        }
      }
    }
  }
  return best;
}

export function automaticBalloonBox(spot) {
  const balloon = letteringContour(spot);
  if (!balloon || spot.customBox || spot.sharedBalloon) return null;
  const body = balloon.body;
  if (spot.box.width < body.width * .75 || spot.box.height < body.height * .72) return null;
  const contour = contourRows(balloon);
  const shape = LETTERING_BLOCK_SHAPE;
  if (!contour.guides.has(shape)) contour.guides.set(shape, findBalloonGuide(balloon, contour, shape));
  return contour.guides.get(shape);
}

export function textBlockFrame(spot) {
  const box = spot.layoutBox ?? spot.placement?.frame ?? automaticBalloonBox(spot)?.box ?? spot.box;
  return { ...box, angle: box.angle ?? 0 };
}

function bandEdges(spot, { shape, enclosed }, upper, lower) {
  const { box } = spot;
  const balloon = enclosed ? null : letteringContour(spot);
  if (upper < box.y - .001 || lower > box.y + box.height + .001) return [0, 0];
  const gutter = Math.max(2, Math.min(box.width, box.height) * .025);
  const mid = box.y + box.height / 2;
  const cut = shape === "hex" ? HEX_CORNER * box.width * 2 * Math.max(Math.abs(upper - mid), Math.abs(lower - mid)) / box.height : 0;
  const left = box.x + gutter + cut;
  const right = box.x + box.width - gutter - cut;
  if (!balloon) return [left, right];
  const { rows } = contourRows(balloon);
  const first = Math.floor((upper - balloon.rowTop) / balloon.scaleY);
  const last = Math.floor((lower - balloon.rowTop) / balloon.scaleY);
  if (first < 0 || last >= rows.length) return [0, 0];

  const inset = Math.max(3, Math.min(balloon.body.width, balloon.body.height) * .035);
  let spans = [[left, right]];
  for (let row = first; row <= last; row += 1) {
    const common = [];
    for (const [begin, end] of spans) {
      for (const [rowLeft, rowRight] of rows[row]) {
        const low = Math.max(begin, rowLeft + inset);
        const high = Math.min(end, rowRight - inset);
        if (high > low) common.push([low, high]);
      }
    }
    if (!common.length) return [0, 0];
    spans = common;
  }
  return spans.reduce((best, span) => span[1] - span[0] > best[1] - best[0] ? span : best);
}

function blockBands(spot, count, geometry, [horizontalPosition, verticalPosition]) {
  const { ascent, descent, leading, horizontal } = geometry;
  const { box, align } = spot;
  const height = (count - 1) * leading + ascent + descent;
  if (height > box.height) return null;
  const firstY = box.y + (box.height - height) * verticalPosition + ascent;
  const edges = [];
  for (let row = 0; row < count; row += 1) {
    const baseline = firstY + row * leading;
    edges.push(bandEdges(spot, geometry, baseline - ascent, baseline + descent));
  }
  if (edges.some(([left, right]) => right <= left)) return null;
  const commonLeft = Math.max(...edges.map(edge => edge[0]));
  const commonRight = Math.min(...edges.map(edge => edge[1]));
  if (commonRight <= commonLeft) return null;
  const x = align === "left" ? commonLeft : align === "right" ? commonRight : commonLeft + (commonRight - commonLeft) * horizontalPosition;
  const capacities = edges.map(([left, right]) => {
    if (align === "left") return (right - x) / horizontal;
    if (align === "right") return (x - left) / horizontal;
    return 2 * Math.min(x - left, right - x) / horizontal;
  });
  if (capacities.some(width => width <= 0)) return null;
  return { x, firstY, height, capacities };
}

function breaksForRows(tokens, bands, shape, widthOf, totalWidth, compact) {
  const count = bands.capacities.length;
  const widest = shape === "hex" && count >= 3 ? Math.max(...bands.capacities) : 0;
  // A short opening line can lead into the rest of a centered phrase.
  const shortOpening = shape === "hex" && compact && count === 2 && tokens.length === 3;
  const factors = widest ? bands.capacities.map(width => Math.max(1 - 2 * HEX_CORNER, width / widest))
    : shortOpening ? [.85, 1] : bands.capacities.map(() => 1);
  const desiredWidth = totalWidth / factors.reduce((sum, factor) => sum + factor, 0);
  const connected = tokens.map((token, index) => !token.end && (
    token.before && !token.hyphen && joinsNext.test(token.text)
    || tokens[index + 1].before && joinsPrevious.test(tokens[index + 1].text)
  ));
  const records = Array.from({ length: count + 1 }, () => []);
  records[0][0] = { cost: 0, breakPenalty: 0 };
  for (let row = 0; row < count; row += 1) {
    const limit = bands.capacities[row];
    const target = Math.min(limit, desiredWidth * factors[row]);
    for (let from = 0; from < tokens.length; from += 1) {
      const previous = records[row][from];
      if (!previous) continue;

      let line = "";
      for (let to = from; to < tokens.length; to += 1) {
        const token = tokens[to];
        line += (to === from ? "" : token.before) + token.text;
        const width = widthOf(line);
        if (width > limit) break;
        const next = to + 1;
        if ((row === count - 1) === (next === tokens.length)) {
          const deviation = line ? (width - target) / Math.max(1, desiredWidth) : 0;
          const wholeParagraph = token.end && (from === 0 || tokens[from - 1].end);
          const orphan = !wholeParagraph && to === from && width < desiredWidth * .5 && tokens.length >= 5;
          const penalty = (orphan ? .55 : 0) + (connected[to] ? 1 : 0);
          const cost = previous.cost + deviation ** 2 + penalty + (token.hyphen ? .12 : 0);
          if (cost < (records[row + 1][next]?.cost ?? Infinity)) {
            records[row + 1][next] = { cost, breakPenalty: previous.breakPenalty + penalty, from, line, width };
          }
        }
        if (token.end) break;
      }
    }
  }

  const last = records[count][tokens.length];
  if (!last) return null;
  const lines = [];
  const widths = [];
  let offset = tokens.length;
  for (let row = count; row > 0; row -= 1) {
    const entry = records[row][offset];
    lines.unshift(entry.line);
    widths.unshift(entry.width);
    offset = entry.from;
  }
  return { lines, widths, cost: last.cost / count, breakPenalty: last.breakPenalty };
}

export function ascentWithoutYoDots(context, text, ascent) {
  const undotted = text.replace(/Ё|Е\u0308/gu, "Е").replace(/ё|е\u0308/gu, "е");
  return undotted === text ? ascent : Math.min(ascent, context.measureText(undotted).actualBoundingBoxAscent ?? ascent);
}

export function centerInk(context, spot, layout, geometry, target = null) {
  const { horizontal, vertical = 1, verticalAlign, ascent, descent, leading, outline = 0 } = geometry;
  const position = verticalPosition(verticalAlign);
  const lines = layout.lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    const metrics = context.measureText(line);
    const alignment = spot.align === "right" ? metrics.width : spot.align === "center" ? metrics.width / 2 : 0;
    const inkAscent = metrics.actualBoundingBoxAscent ?? (ascent - outline) / vertical;
    const centeringAscent = position === .5 ? ascentWithoutYoDots(context, line, inkAscent) : inkAscent;
    return [{
      left: (-alignment - (metrics.actualBoundingBoxLeft ?? 0)) * horizontal - outline,
      right: ((metrics.actualBoundingBoxRight ?? metrics.width) - alignment) * horizontal + outline,
      top: index * leading - inkAscent * vertical - outline,
      centeringTop: index * leading - centeringAscent * vertical - outline,
      bottom: index * leading + (metrics.actualBoundingBoxDescent ?? (descent - outline) / vertical) * vertical + outline,
    }];
  });
  if (!lines.length) return layout;
  const left = Math.min(...lines.map(line => line.left));
  const right = Math.max(...lines.map(line => line.right));
  const top = Math.min(...lines.map(line => line.top));
  const bottom = Math.max(...lines.map(line => line.bottom));
  if (right <= left || bottom <= top) return layout;

  const { box } = spot;
  const centeringTop = Math.min(...lines.map(line => line.centeringTop));
  const firstY = target ? target.y - (centeringTop + bottom) / 2
    : box.y + (box.height - (bottom - centeringTop)) * position - centeringTop;
  const midpoint = target?.x ?? box.x + box.width / 2;
  const requestedX = spot.align === "center" ? midpoint - (left + right) / 2 : layout.x;
  function placementAt(baseline) {
    let min = -Infinity;
    let max = Infinity;
    // The visible dots and other marks still need room inside the shape.
    for (const line of lines) {
      const [start, end] = bandEdges(spot, geometry, baseline + line.top, baseline + line.bottom);
      min = Math.max(min, start - line.left);
      max = Math.min(max, end - line.right);
      if (max < min) return null;
    }
    const x = clamp(requestedX, min, max);
    const centerOffset = Math.abs(baseline - firstY) / box.height
      + (spot.align === "center" ? Math.abs(x - requestedX) / box.width : 0);
    return { ...layout, x, firstY: baseline, centerOffset, inkBounds: rect(x + left, baseline + top, right - left, bottom - top) };
  }

  let best = placementAt(firstY);
  if (best?.centerOffset === 0) return best;
  const fallback = placementAt(layout.firstY);
  if (fallback && (!best || fallback.centerOffset < best.centerOffset)) best = fallback;

  // Approach the requested baseline until a line touches the available space.
  let requested = firstY;
  let fitting = layout.firstY;
  for (let step = 0; step < 8 && Math.abs(fitting - requested) > .125; step += 1) {
    const baseline = (requested + fitting) / 2;
    const placement = placementAt(baseline);
    if (!placement) {
      requested = baseline;
      continue;
    }
    fitting = baseline;
    if (!best || placement.centerOffset < best.centerOffset) best = placement;
  }
  return best;
}

export function fitBlock(context, text, spot, geometry) {
  const { shape, horizontal, ascent, descent, leading, targetArea, tryOffsets, outline = 0 } = geometry;
  if (text.length > 3600) return null;
  const paragraphs = text.split("\n");
  const cache = new Map();
  const widthOf = line => {
    if (!cache.has(line)) cache.set(line, widthWithOverhang(context, line) + 2 * outline / horizontal);
    return cache.get(line);
  };
  let maximum = spot.box.width * .94 / horizontal;
  if (geometry.splitToNarrowBands && shape === "hex") {
    const [left, right] = bandEdges(spot, geometry, spot.box.y, spot.box.y);
    maximum = Math.max(1, (right - left) / horizontal);
  }
  const tokens = makeTokens(paragraphs, widthOf, geometry.keepWords ? Infinity : maximum);
  if (tokens.length > 110) return null;
  const compact = spot.align === "center" && paragraphs.length === 1 && tokens.length <= 3
    && spot.box.width >= 1.6 * spot.box.height;
  const upper = Math.min(punctuationText(text) ? 1 : 24, tokens.length, Math.floor((spot.box.height - ascent - descent) / leading) + 1);
  const totalWidth = paragraphs.reduce((total, paragraph) => total + widthOf(paragraph.replace(/\s+/gu, " ").trim()), 0);
  const offsets = [.5, .34, .66];
  const vertical = verticalPosition(geometry.verticalAlign);
  const nearEdge = vertical === 0 ? .16 : .84;
  const rows = vertical === .5 ? offsets : [vertical, nearEdge, .5];
  const positions = tryOffsets ? (spot.align === "center" ? offsets : [.5]).flatMap(x => rows.map(y => [x, y])) : [[.5, vertical]];
  let best = null;
  let bestScore = Infinity;
  for (let count = paragraphs.length; count <= upper; count += 1) {
    for (const position of positions) {
      const bands = blockBands(spot, count, geometry, position);
      if (!bands) continue;
      const result = breaksForRows(tokens, bands, shape, widthOf, totalWidth, compact);
      if (!result) continue;
      const width = Math.max(...result.widths) * horizontal;
      const aspect = Math.max(.2, width / bands.height);
      const goal = shape === "square" ? 1.24 : 1.38;
      const stretch = Math.log(aspect / goal);
      const shapeCost = tokens.length > 2 ? .20 * stretch ** 2 : 0;
      const meanWidth = result.widths.reduce((sum, length) => sum + length, 0) / result.widths.length;
      const coverage = targetArea ? meanWidth * horizontal * bands.height / targetArea : null;
      const coverageCost = targetArea ? balloonCoverageCost(coverage) * (tryOffsets ? 3 : 1.1) : 0;
      const centerCost = (Math.abs(position[0] - .5) + Math.abs(position[1] - vertical)) * .08;
      const baseScore = result.cost + result.breakPenalty * .12 + shapeCost + .035 * (count - paragraphs.length) + coverageCost + centerCost;
      if (baseScore >= bestScore) continue;
      const candidate = centerInk(context, spot, {
        lines: result.lines, x: bands.x, firstY: bands.firstY, width, coverage, breakPenalty: result.breakPenalty, clipped: false,
      }, geometry);
      if (!candidate) continue;
      const score = baseScore + (candidate.centerOffset ?? 1);
      if (score < bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    // Keep text together when it already fits the frame or explicit paragraph breaks.
    if (best && (geometry.wrapToWidth || compact || count === paragraphs.length && count > 1)) break;
  }
  return best;
}
