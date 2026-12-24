import { overlapRatio, padRect, unionRects } from "../../dist/model.mjs";
import { readingKey } from "../../dist/ocr-language.mjs";
import { stroke } from "../../dist/ocr-fragments.mjs";

function candidate(spot) {
  if (spot.source !== "ocr" || spot.sharedBalloon || spot.balloon?.steppedBox || spot.balloon?.enclosingBounds
    || spot.inkBoxes.some(row => row.layerKey != null)) return null;
  const rows = spot.inkBoxes.map(row => row.box);
  const mark = stroke(spot);
  const size = Math.max(...rows.map(row => mark ? Math.max(row.width, row.height)
    : spot.vertical ? row.width : row.height));
  return { spot, rows, mark, size, ink: unionRects(rows) };
}

function closePair(a, b) {
  const size = Math.max(a.size, b.size);
  const A = a.spot.box, B = b.spot.box;
  const anchors = Math.hypot(A.x - B.x, A.y - B.y);
  const gapX = Math.max(0, a.ink.x - b.ink.x - b.ink.width, b.ink.x - a.ink.x - a.ink.width);
  const gapY = Math.max(0, a.ink.y - b.ink.y - b.ink.height, b.ink.y - a.ink.y - a.ink.height);
  const gap = Math.hypot(gapX, gapY);
  const marks = a.mark && b.mark;
  const distance = marks ? 1.1 : (a.mark || b.mark) ? .65 : .38;
  if (gap > size * distance) return false;
  if (anchors > size * 1.65 && overlapRatio(A, B) < .55 && !a.mark && !b.mark) return false;

  // Real balloons can touch. Only allow an exception for tiny contours
  // inside a glyph or a pair of aligned marks within one letter.
  const rimA = a.spot.balloon, rimB = b.spot.balloon;
  if (rimA?.closedContour && rimB?.closedContour && rimA !== rimB) {
    if (marks) return anchors <= size * 1.65 && Math.abs(A.x - B.x) < size * .65
      && [A, B].every(box => Math.max(box.width, box.height) <= size * 2.5);
    if (!rimA.bounds || !rimB.bounds || overlapRatio(rimA.bounds, rimB.bounds) < .85) return false;
  }
  return true;
}

function confirms(spot, pair) {
  const text = readingKey(spot.original);
  if (!text || !(spot.confidence >= 75) || spot.sharedBalloon) return false;
  // The second reading must cover both pieces with actual text. A loose
  // paragraph rectangle covering a neighboring bubble isn't evidence.
  return pair.every(part => {
    const key = readingKey(part.spot.original);
    if (!part.mark && key && !text.includes(key)) return false;
    return part.rows.every(row => spot.inkBoxes.some(({ box }) =>
      overlapRatio(row, box) >= .65 && box.width >= row.width * .65 && box.height >= row.height * .65));
  });
}

// One bounded rescan per suspicious pair. Never feed its result back into
// the detector, so a chain of neighboring bubbles cannot cascade.
export async function retryNearby(canvas, spots, read, signal) {
  if (spots.length < 2) return spots;
  const parts = spots.map(candidate).filter(Boolean);
  const pairs = [];
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const a = parts[i], b = parts[j];
      if (closePair(a, b)) pairs.push([a, b]);
    }
  }
  const remaining = new Set(spots);
  for (const [a, b] of pairs) {
    if (!remaining.has(a.spot) || !remaining.has(b.spot)) continue;
    signal.throwIfAborted();
    const size = Math.max(a.size, b.size);
    // Two marks might occupy only a single letter of a longer word.
    const margins = [[.7, .6], [1.15, 1], [3.5, 1.5]];
    const [dx, dy] = margins[Number(a.mark) + Number(b.mark)];
    const box = padRect(unionRects([a.ink, b.ink]), size * dx, size * dy, canvas.width, canvas.height);
    let fresh;
    try {
      fresh = await read(box);
    } catch (error) {
      signal.throwIfAborted();
      console.warn("OCR retry", error);
      continue;
    }
    signal.throwIfAborted();
    // Ignore extra detections in the crop margin (e.g. rays on the rim).
    // Two competing readings of the target itself are still ambiguous.
    const hits = fresh.filter(spot => spot.inkBoxes.some(({ box }) =>
      overlapRatio(box, a.ink) > .35 || overlapRatio(box, b.ink) > .35));
    if (hits.length !== 1 || !confirms(hits[0], [a, b])) continue;
    if (spots.some(other => other !== a.spot && other !== b.spot && other.inkBoxes.some(row =>
      hits[0].inkBoxes.some(freshRow => overlapRatio(freshRow.box, row.box) > .6)))) continue;
    remaining.delete(a.spot);
    remaining.delete(b.spot);
    remaining.add({ ...hits[0], source: "ocr" });
  }
  return [...remaining];
}
