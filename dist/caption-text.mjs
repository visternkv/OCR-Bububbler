import { luminance } from "./balloons.mjs";
import { distanceToMarks, inkComponents } from "./ink-components.mjs";
import { clamp, rect, unionRects } from "./model.mjs";

const centerX = box => box.x + box.width / 2;
const centerY = box => box.y + box.height / 2;

// Keep dark strokes near the bright outline of a caption.
export function outlinedCaptionInk({ width, height, data }, radius) {
  const dark = new Uint8Array(width * height);
  const white = new Uint8Array(dark.length);
  for (let i = 0; i < dark.length; i += 1) {
    const offset = i * 4;
    if (data[offset + 3] < 215) continue;
    const gray = luminance(data[offset], data[offset + 1], data[offset + 2]);
    dark[i] = Number(gray <= 104);
    white[i] = Number(gray >= 227 && Math.min(data[offset], data[offset + 1], data[offset + 2]) >= 204);
  }
  const distance = distanceToMarks(white, width, height, radius);
  for (let i = 0; i < dark.length; i += 1) dark[i] &= Number(distance[i] <= radius);
  return dark;
}

export function captionEraseMask(image, radius) {
  const ink = outlinedCaptionInk(image, radius);
  const distances = distanceToMarks(ink, image.width, image.height, radius);
  const { data } = image;
  for (let i = 0; i < distances.length; i += 1) {
    if (distances[i] > radius) continue;
    const offset = i * 4;
    const gray = luminance(data[offset], data[offset + 1], data[offset + 2]);
    ink[i] = Number(distances[i] <= 2 || gray <= 116 || gray >= 209);
  }
  return ink;
}

function captionEdges(gray, width, height) {
  const inset = Math.floor(width * .04);
  const step = Math.max(2, Math.floor(width / 125));
  const offset = clamp(Math.round(width * .009), 4, 9);
  const minimum = Math.ceil((width - 2 * inset) / step * .57);
  const top = [];
  const bottom = [];
  function addEdge(edges, y, score) {
    const last = edges.at(-1);
    if (!last || y - last.end > 1) edges.push({ y, end: y, score });
    else {
      last.end = y;
      if (score > last.score) Object.assign(last, { y, score });
    }
  }
  for (let y = offset; y < height - offset; y += 1) {
    let gains = 0;
    let losses = 0;
    let lightening = 0;
    let darkening = 0;
    for (let x = inset; x < width - inset; x += step) {
      const above = gray[(y - offset) * width + x];
      const below = gray[(y + offset) * width + x];
      const change = below - above;
      if (change >= 18 && below >= 110) {
        gains += 1;
        lightening += change;
      } else if (change <= -18 && above >= 110) {
        losses += 1;
        darkening -= change;
      }
    }
    if (gains >= minimum) addEdge(top, y, lightening);
    if (losses >= minimum) addEdge(bottom, y, darkening);
  }
  return { top, bottom };
}

function glyphRows(parts) {
  const rows = [];
  for (const part of parts.sort((a, b) => a.top - b.top)) {
    const last = rows.at(-1);
    if (!last || part.top > last.bottom + 1) rows.push({ bottom: part.bottom, parts: [part] });
    else {
      last.bottom = Math.max(last.bottom, part.bottom);
      last.parts.push(part);
    }
  }
  return rows;
}

function captionTracks(image, band, radius) {
  const insetX = Math.floor(band.width * .11);
  const insetY = Math.ceil(band.height * .13);
  const width = band.width - 2 * insetX;
  const height = band.height - 2 * insetY;
  const top = band.y + insetY;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const start = ((top + y) * image.width + insetX) * 4;
    data.set(image.data.subarray(start, start + width * 4), y * width * 4);
  }
  const mask = outlinedCaptionInk({ data, width, height }, radius);
  const components = inkComponents(mask, width, height);
  const strokes = components.filter(part => part.h >= Math.max(4, band.height * .032)
    && part.h <= band.height * .52 && part.w <= part.h * 2.6 && part.pixels >= 6);
  const toBox = part => rect(part.left, part.top, part.w, part.h);
  const tracks = [];
  for (const row of glyphRows(strokes)) {
    const rowHeight = row.bottom - row.parts[0].top + 1;
    const groups = [];
    for (const part of row.parts.sort((a, b) => a.left - b.left)) {
      const last = groups.at(-1);
      if (!last || part.left - last.right > rowHeight * .8) groups.push({ right: part.right, parts: [part] });
      else {
        last.right = Math.max(last.right, part.right);
        last.parts.push(part);
      }
    }
    for (const group of groups) {
      if (group.parts.length < 3) continue;
      const box = unionRects(group.parts.map(toBox));
      const density = group.parts.reduce((sum, part) => sum + part.pixels, 0) / (box.width * box.height);
      if (box.height < Math.max(9, band.height * .075) || box.width < box.height * 1.4
        || Math.abs(centerX(box) - width / 2) > width * .23 || Math.abs(centerY(box) - height / 2) > height * .37
        || density < .075 || density > .72) continue;
      const neighbors = components.filter(part => part.h <= box.height * .32 && part.w <= box.height * 1.25
        && part.x >= box.x - box.height * .29 && part.x <= box.x + box.width + box.height * .75
        && part.y >= box.y && part.y <= box.y + box.height + box.height * .1);
      const ink = unionRects([box, ...neighbors.map(toBox)]);
      const terminalDash = neighbors.some(part => part.left >= box.x + box.width - 1 && part.w >= box.height * .54
        && part.w > part.h * 4 && Math.abs(part.y - centerY(box)) <= box.height * .19);
      tracks.push({ ...rect(insetX + ink.x, top + ink.y, ink.width, ink.height), terminalDash });
    }
  }
  return tracks;
}

function completeCaptionRows(fragments, narration, band) {
  const rows = [];
  for (const fragment of fragments.sort((a, b) => a.y - b.y)) {
    const sameRow = rows.findLast(row => Math.abs(centerY(row) - centerY(fragment)) <= Math.max(row.height, fragment.height) * .32);
    if (sameRow) Object.assign(sameRow, unionRects([sameRow, fragment]), { terminalDash: sameRow.terminalDash || fragment.terminalDash });
    else rows.push(fragment);
  }
  if (!rows.length) return rows;
  const typicalHeight = Math.max(...rows.map(row => row.height));
  const center = centerX(unionRects(rows));
  for (const track of narration) {
    const box = track.box;
    if (track.vertical || !(track.toneSupport >= 8) || track.mode.endsWith("light")
      || box.width < box.height * 2.4 || box.width > band.width * .76
      || box.y < band.y + typicalHeight * .45 || box.y + box.height > band.y + band.height - typicalHeight * .45
      || Math.abs(centerX(box) - center) > band.width * .12 || box.height < typicalHeight * .64 || box.height > typicalHeight * 1.46) continue;
    const sameRow = rows.find(row => Math.abs(centerY(row) - centerY(box)) <= typicalHeight * .36);
    if (sameRow) Object.assign(sameRow, unionRects([sameRow, box]), { terminalDash: sameRow.terminalDash || track.terminalDash });
    else if (rows.some(row => Math.abs(centerY(row) - centerY(box)) <= typicalHeight * 2.15)) {
      rows.push({ ...box, terminalDash: track.terminalDash });
    }
  }
  return rows.sort((a, b) => a.y - b.y);
}

export function findCaptionRegions(image, imageBox, supportingTracks = []) {
  const { width, height, data } = image;
  if (width < 160 || height < 44) return [];
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i += 1) {
    const offset = i * 4;
    gray[i] = luminance(data[offset], data[offset + 1], data[offset + 2]);
  }
  const edges = captionEdges(gray, width, height);
  const radius = clamp(Math.round(width * .008), 3, 8);
  const scaleX = imageBox.width / width;
  const scaleY = imageBox.height / height;
  const toPage = box => rect(imageBox.x + box.x * scaleX, imageBox.y + box.y * scaleY, box.width * scaleX, box.height * scaleY);
  const narration = supportingTracks.map(track => ({ ...track,
    box: rect((track.box.x - imageBox.x) / scaleX, (track.box.y - imageBox.y) / scaleY,
      track.box.width / scaleX, track.box.height / scaleY) }));
  const regions = [];
  for (const top of edges.top) {
    const end = edges.bottom.find(edge => edge.y >= top.y + Math.max(32, width * .055));
    if (!end || end.y - top.y > width * .46) continue;
    const band = rect(0, top.y, width, end.y - top.y);
    const lines = completeCaptionRows(captionTracks(image, band, radius), narration, band);
    if (!lines.length) continue;
    const ink = unionRects(lines);
    const lineHeight = Math.max(...lines.map(line => line.height));
    const bodyWidth = Math.min(width, Math.ceil(Math.max(ink.width * 1.46, ink.width + lineHeight * 1.2)));
    const left = clamp(Math.round(centerX(ink) - bodyWidth / 2), 0, width - bodyWidth);
    const body = rect(left, band.y + 3, bodyWidth, band.height - 6);
    const samples = [];
    for (const y of [band.y + Math.floor(band.height * .16), end.y - Math.floor(band.height * .16)]) {
      for (let x = left; x < left + bodyWidth; x += 8) samples.push(gray[y * width + x]);
    }
    samples.sort((a, b) => a - b);
    const shade = samples[Math.floor(samples.length / 2)];
    const bounds = toPage(body);
    regions.push({
      caption: toPage(band), outlineRadius: radius * scaleY, bounds, body: bounds,
      ink: toPage(ink), lines: lines.map(line => ({ ...toPage(line), terminalDash: line.terminalDash })), lineHeight: lineHeight * scaleY,
      color: [shade, shade, shade, 255], scaleX, scaleY, originX: imageBox.x, rowTop: bounds.y,
      gridLeft: left, gridWidth: bodyWidth, quality: .94,
      rows: {
        left: new Int32Array(body.height).fill(left),
        right: new Int32Array(body.height).fill(left + bodyWidth - 1),
        mask: new Uint8Array(bodyWidth * body.height),
      },
    });
  }
  return regions;
}
