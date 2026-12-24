import { canvasOf, releaseCanvas } from "../../dist/assets.mjs";
import { distanceToMarks, inkComponents } from "../../dist/ink-components.mjs";
import { overlapRatio, unionRects } from "../../dist/model.mjs";
import { stroke } from "../../dist/ocr-fragments.mjs";

const cx = box => box.x + box.width / 2;
const cy = box => box.y + box.height / 2;

// Broken or brightly colored rays can make OCR report ordinary captions.
// Look for the continuous pale interior independently of its outline.
function* roundInteriors(canvas, retry) {
  const width = Math.ceil(canvas.width / 3), height = Math.ceil(canvas.height / 3);
  const tmp = canvasOf(width, height);
  const fill = new Uint8Array(width * height);
  try {
    const ctx = tmp.getContext("2d");
    ctx.drawImage(canvas, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    for (let i = 0, p = 0; i < fill.length; i++, p += 4) {
      fill[i] = data[p+3] >= 135 && Math.min(data[p], data[p+1], data[p+2]) >= 208 ? 1 : 0;
    }
  } finally {
    releaseCanvas(tmp);
  }
  yield* findOvals(canvas, fill, width, height, 0);
  if (!retry()) return;
  // On white artwork the spaces between rays connect the bubble to the
  // page. Close narrow gaps in the outline on a separate mask only.
  const distance = distanceToMarks(fill.map(pixel => 1 - pixel), width, height, 2);
  for (let i = 0; i < fill.length; i++) fill[i] = distance[i] > 2 ? 1 : 0;
  yield* findOvals(canvas, fill, width, height, 2);
}

function* findOvals(canvas, fill, width, height, inset) {
  for (const part of inkComponents(fill.slice(), width, height)) {
    const { left, top, w, h } = part;
    if (Math.min(w,h) < 14 || part.fill < .38 || Math.max(w,h) > 3.2 * Math.min(w,h)) continue;
    if (left <= 0 || top <= 0 || part.right >= width - 1 || part.bottom >= height - 1) continue;
    // Require an oval edge in all directions. This rejects a white page,
    // a joined pair of lobes and stepped rectangular narration boxes.
    let hits = 0;
    for (let ray = 0; ray < 32; ray++) {
      const a = ray * Math.PI / 16;
      const dx = Math.cos(a) * w / 2, dy = Math.sin(a) * h / 2;
      const bright = radius => {
        const x = Math.round(part.x + radius * dx), y = Math.round(part.y + radius * dy);
        return x >= 0 && x < width && y >= 0 && y < height && fill[y * width + x];
      };
      if (bright(.9) && !bright(1.1)) hits++;
    }
    if (hits >= 25) yield {
      x: (left - inset) * canvas.width / width, y: (top - inset) * canvas.height / height,
      width: (w + 2 * inset) * canvas.width / width, height: (h + 2 * inset) * canvas.height / height,
    };
  }
}

function inside(body, ink) {
  return overlapRatio(body, ink) >= .94 && ink.width <= body.width && ink.height <= body.height
    && Math.hypot((cx(ink) - cx(body)) / body.width, (cy(ink) - cy(body)) / body.height) < .44;
}

function sameParagraph(parts) {
  // A dot with its own little contour may be a letter counter. Leave it
  // separate until a local OCR pass can read the surrounding letters.
  if (parts.length > 1 && parts.some(part => stroke(part.spot))) return false;
  const contours = [...new Set(parts.filter(s => s.balloon?.closedContour).map(s => s.balloon))];
  // Duplicate detections of the same rim may have distinct identities.
  // Separate enclosed lobes retain their own numbers.
  const area = b => b.width * b.height;
  if (contours.some((a, i) => contours.slice(i + 1).some(b =>
    !a.bounds || !b.bounds || overlapRatio(a.bounds, b.bounds) < .8
    || Math.min(area(a.bounds), area(b.bounds)) < .65 * Math.max(area(a.bounds), area(b.bounds))))) return false;
  for (let i = 1; i < parts.length; i++) {
    const above = parts[i - 1], below = parts[i];
    const a = above.ink, b = below.ink;
    const line = Math.max(a.height / above.lines, b.height / below.lines);
    const gap = b.y - (a.y + a.height);
    if (gap > line * 1.35 || Math.abs(cx(a) - cx(b)) > Math.max(a.width,b.width) * .55 + line * .5) return false;
    if (gap < -line * .6 && Math.min(a.x + a.width,b.x + b.width) - Math.max(a.x,b.x) < -line) return false;
  }
  return true;
}

export function groupInBubbles(canvas, spots) {
  const eligible = spot => !spot.sharedBalloon && !spot.balloon?.enclosingBounds && !spot.balloon?.steppedBox
    && spot.source !== "layer" && !spot.inkBoxes.some(item => item.layerKey != null);
  const available = new Set(spots.filter(eligible));
  if (!available.size || (available.size === 1 && [...available][0].balloon?.closedContour)) return spots;
  const output = spots.filter(spot => !available.has(spot));
  for (const body of roundInteriors(canvas, () => available.size >= 2)) {
    const parts = [];
    for (const spot of available) {
      const ink = unionRects(spot.inkBoxes.map(item => item.box));
      if (inside(body, ink)) parts.push({ spot, ink, lines: spot.inkBoxes.length, balloon: spot.balloon });
    }
    if (!parts.length || (parts.length === 1 && parts[0].balloon?.closedContour)) continue;
    parts.sort((a,b) => a.ink.y - b.ink.y || a.ink.x - b.ink.x);
    if (!sameParagraph(parts)) continue;
    const combined = unionRects(parts.map(p => p.ink));
    if (Math.abs(cx(combined) - cx(body)) > body.width * .26
      || Math.abs(cy(combined) - cy(body)) > body.height * .27) continue;

    const members = parts.map(p => p.spot);
    const inner = { x: body.x + .075 * body.width, y: body.y + .1 * body.height,
      width: body.width * .85, height: body.height * .8 };
    const first = members[0];
    output.push({
      ...first, box: inner, roundBody: true, original: members.map(s => s.original).join("\n"),
      inkBoxes: members.flatMap(s => s.inkBoxes),
      firstWordSize: members.find(s => s.firstWordSize)?.firstWordSize,
      confidence: members.every(s => s.confidence == null) ? null : Math.min(...members.map(s => s.confidence ?? 100)),
    });
    for (const s of members) available.delete(s);
  }
  return [...output, ...available];
}
