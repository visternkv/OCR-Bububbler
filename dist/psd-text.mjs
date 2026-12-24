import { canvasOf, releaseCanvas } from "./assets.mjs";
import { availableFontIds, fontFor } from "./font-library.mjs";
import { clamp, rect, unionRects } from "./model.mjs";
import { textDelta } from "./text-punctuation.mjs";

export function canEditPsdText(text) {
  return typeof text?.text === "string" && text.orientation !== "vertical" && !text.textPath && !text.textOnPath;
}

function runSpans(runs, length) {
  let offset = 0;
  const spans = [];
  for (const run of runs ?? []) {
    const end = Math.min(length, offset + Math.max(0, run.length));
    if (end > offset) spans.push({ start: offset, end, style: run.style });
    offset = end;
  }
  if (offset < length) spans.push({ start: offset, end: length, style: {} });
  return spans;
}

export function psdFirstWordSize(data) {
  const first = data?.text?.search(/[\p{L}\p{N}]/u) ?? -1;
  if (first < 0) return;
  const run = runSpans(data.styleRuns, data.text.length).find(span => first >= span.start && first < span.end);
  const size = run?.style?.fontSize ?? data.style?.fontSize;
  const [a, b, c, d] = data.transform ?? [1, 0, 0, 1];
  const axis = data.orientation === "vertical" ? Math.hypot(a, b) : Math.hypot(c, d);
  const fontSize = size * axis;
  if (Number.isFinite(fontSize) && fontSize > 0) return { fontSize };
}

function remapRuns(runs, before, after, { start, previousEnd, nextEnd }) {
  if (!runs?.length || !after.length) return undefined;
  if (!before.length) return [{ length: after.length, style: runs[0].style }];
  let offset = 0;
  const changed = [];
  for (const run of runSpans(runs, before.length)) {
    const end = run.end >= previousEnd ? run.end + nextEnd - previousEnd
      : run.end <= start ? run.end : Math.min(run.end, nextEnd);
    if (end > offset) changed.push({ length: end - offset, style: run.style });
    offset = end;
  }
  return changed;
}

function paragraphs(text) {
  let start = 0;
  return text.split("\n").map(value => {
    const end = start + value.length;
    const line = { start, end, value };
    start = end + 1;
    return line;
  });
}

export function replacePsdText(data, value) {
  const before = data.text;
  const text = value.replace(/\r\n?/gu, "\n");
  if (text === before) return data;
  const delta = textDelta(before, text);
  const styleRuns = remapRuns(data.styleRuns, before, text, delta);
  const remapped = remapRuns(data.paragraphStyleRuns, before, text, delta);
  const spanStyles = runSpans(remapped, text.length);
  const paragraphStyleRuns = remapped && paragraphs(text).map(({ start, end }) => ({
    length: end - start + Number(end < text.length),
    style: spanStyles.find(span => start < span.end)?.style ?? spanStyles.at(-1)?.style ?? {},
  }));
  return { ...data, text, styleRuns, paragraphStyleRuns, bounds: undefined, boundingBox: undefined,
    ...(!text && { style: { ...data.style, ...data.styleRuns?.[0]?.style },
      paragraphStyle: { ...data.paragraphStyle, ...data.paragraphStyleRuns?.[0]?.style } }) };
}

export function applyPsdPunctuation(data, text, removed) {
  if (data.text === text) return data;
  function shorten(runs) {
    if (!runs?.length || !removed.length) return runs;
    let end = 0;
    let index = 0;
    return runs.flatMap(run => {
      const start = index;
      end += run.length;
      while (index < removed.length && removed[index] < end) index += 1;
      const length = run.length - (index - start);
      return length > 0 ? [{ ...run, length }] : [];
    });
  }
  return { ...data, text, styleRuns: shorten(data.styleRuns), paragraphStyleRuns: shorten(data.paragraphStyleRuns),
    bounds: undefined, boundingBox: undefined };
}

function layerRgb(color) {
  if (!color) return null;
  if ([color.r, color.g, color.b].every(Number.isFinite)) return [color.r, color.g, color.b];
  if ([color.fr, color.fg, color.fb].every(Number.isFinite)) return [color.fr, color.fg, color.fb].map(value => value * 255);
  if (Number.isFinite(color.k)) {
    const black = 1 - color.k / 100;
    return [color.c ?? 0, color.m ?? 0, color.y ?? 0].map(channel => (1 - channel / 100) * black * 255);
  }
  return null;
}

function layerColor(color) {
  const rgb = layerRgb(color);
  return rgb ? `rgba(${rgb.join(", ")}, ${color.a ?? 1})` : "#1d1920";
}

function runFont(style, data, faces) {
  const family = style.font?.name;
  const face = faces.get(family);
  const fallbacks = '"NotoKorean", Golos, Arial, sans-serif';
  const css = face?.css ? `${face.css}, ${fallbacks}` : family ? `${JSON.stringify(family)}, ${fallbacks}` : fallbacks;
  const size = clamp(style.fontSize || 16, 1, 2000);
  const superScript = style.fontBaseline === 1;
  const subScript = style.fontBaseline === 2;
  const scriptScale = superScript ? data.superscriptSize || .65 : subScript ? data.subscriptSize || .65 : 1;
  const shift = (style.baselineShift || 0) + size * (superScript ? data.superscriptPosition || .33 : subScript ? -(data.subscriptPosition || .18) : 0);
  const weight = style.fauxBold ? 700 : face?.weight ?? 400;
  const slant = style.fauxItalic ? "italic" : face?.style ?? "normal";
  return { style, font: `${slant} ${weight} ${size * scriptScale}px ${css}`, size, shift,
    horizontal: style.horizontalScale || 1, vertical: style.verticalScale || 1,
    spacing: (style.tracking || 0) * size / 1000,
    leading: (style.autoLeading === false && style.leading > 0 ? style.leading : size * 1.2),
    color: layerColor(style.fillColor), stroke: layerColor(style.strokeColor),
  };
}

function setFont(context, font) {
  context.font = font.font;
  context.fontKerning = font.style.autoKerning === false ? "none" : "normal";
  context.letterSpacing = font.spacing + "px";
  context.fontVariantCaps = font.style.fontCaps === 1 ? "small-caps" : "normal";
}

function paragraphBox(data) {
  const b = data.boxBounds;
  return data.shapeType === "box" && b?.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1]
    ? rect(b[0], b[1], b[2] - b[0], b[3] - b[1]) : null;
}

function composeText(context, data, box) {
  const faces = new Map(availableFontIds().map(fontFor).map(face => [face.psd, face]));
  const base = runFont(data.style ?? {}, data, faces);
  const spans = runSpans(data.styleRuns, data.text.length).map(span => ({ ...span, font: runFont({ ...data.style, ...span.style }, data, faces) }));
  const paragraphStyles = runSpans(data.paragraphStyleRuns, data.text.length);
  context.textAlign = "left";
  context.textBaseline = "alphabetic";

  function pieces(from, to) {
    const result = [];
    for (const { start, end, font } of spans) {
      if (end <= from) continue;
      if (start >= to) break;
      const value = data.text.slice(Math.max(from, start), Math.min(to, end));
      const text = font.style.fontCaps === 2 ? value.toLocaleUpperCase("ru") : value;
      setFont(context, font);
      const metrics = context.measureText(text);
      result.push({ text, font, metrics, width: metrics.width * font.horizontal });
    }
    return result;
  }

  const widthOf = row => row.reduce((width, part) => width + part.width, 0);
  function wrap({ start, end, value }, maxWidth) {
    if (!box || !value.trim()) return [pieces(start, end)];
    const rows = [];
    let from = start;
    let to = start;
    for (const word of value.matchAll(/\S+/gu)) {
      const at = start + word.index;
      const next = at + word[0].length;
      if (to > from && widthOf(pieces(from, next)) > maxWidth) {
        rows.push(pieces(from, to));
        from = at;
      }
      if (widthOf(pieces(from, next)) > maxWidth) {
        let limit = from;
        for (const letter of data.text.slice(from, next)) {
          if (limit > from && widthOf(pieces(from, limit + letter.length)) > maxWidth) {
            rows.push(pieces(from, limit));
            from = limit;
          }
          limit += letter.length;
        }
      }
      to = next;
    }
    rows.push(pieces(from, end));
    return rows;
  }

  const [anchorX, anchorY] = data.pointBase ?? [0, 0];
  let baseline = box ? null : anchorY;
  const commands = [];
  for (const paragraph of paragraphs(data.text)) {
    const style = { ...data.paragraphStyle, ...paragraphStyles.find(span => paragraph.start < span.end)?.style };
    const startIndent = style.startIndent ?? 0;
    const endIndent = style.endIndent ?? 0;
    const justification = style.justification ?? "left";
    const align = justification.endsWith("center") ? .5 : justification.endsWith("right") ? 1 : 0;
    const maxWidth = box ? Math.max(1, box.width - startIndent - endIndent) : Infinity;
    const x = box ? box.x + startIndent + maxWidth * align : anchorX;
    if (baseline != null) baseline += style.spaceBefore ?? 0;
    for (const row of wrap(paragraph, maxWidth)) {
      const ascent = Math.max(base.size * .78, ...row.map(({ metrics, font }) => (metrics.fontBoundingBoxAscent || font.size * .78) * font.vertical + font.shift));
      if (baseline == null) baseline = box.y + ascent + (style.spaceBefore ?? 0);
      let left = x - widthOf(row) * align;
      for (const part of row) {
        commands.push({ ...part, x: left, y: baseline - part.font.shift });
        left += part.width;
      }
      baseline += Math.max(base.leading, ...row.map(({ font }) => font.leading * font.vertical));
    }
    baseline += style.spaceAfter ?? 0;
  }
  return commands;
}

function rasterBounds(commands, matrix, box, page) {
  const [a, b, c, d, e, f] = matrix;
  const areas = commands.filter(({ text }) => text.trim()).map(({ x, y, metrics, font, width }) => {
    const extra = Math.max(1, font.style.outlineWidth ?? 0);
    const left = x - Math.max(0, metrics.actualBoundingBoxLeft ?? 0) * font.horizontal - extra;
    const right = x + Math.max(width, (metrics.actualBoundingBoxRight ?? 0) * font.horizontal) + extra;
    const top = y - (metrics.actualBoundingBoxAscent ?? font.size * .8) * font.vertical - extra;
    const bottom = y + Math.max(metrics.actualBoundingBoxDescent ?? font.size * .2, font.style.underline ? font.size * .19 : 0) * font.vertical + extra;
    return rect(left, top, right - left, bottom - top);
  });
  if (!areas.length) return null;
  const area = unionRects(areas);
  const x1 = box ? Math.max(area.x, box.x) : area.x;
  const y1 = box ? Math.max(area.y, box.y) : area.y;
  const x2 = box ? Math.min(area.x + area.width, box.x + box.width) : area.x + area.width;
  const y2 = box ? Math.min(area.y + area.height, box.y + box.height) : area.y + area.height;
  if (x2 <= x1 || y2 <= y1) return null;
  const corners = [x1, x2].flatMap(x => [y1, y2].map(y => rect(a * x + c * y + e, b * x + d * y + f, 0, 0)));
  const bounds = unionRects(corners);
  const left = Math.max(0, Math.floor(bounds.x));
  const top = Math.max(0, Math.floor(bounds.y));
  const right = Math.min(page.width, Math.ceil(bounds.x + bounds.width));
  const bottom = Math.min(page.height, Math.ceil(bounds.y + bounds.height));
  return right > left && bottom > top ? rect(left, top, right - left, bottom - top) : null;
}

export function rasterPsdText(layer, data, page) {
  if (!data.text.trim()) return null;
  const measure = canvasOf(1, 1);
  const box = paragraphBox(data);
  const matrix = data.transform?.length === 6 && data.transform.every(Number.isFinite) ? data.transform
    : [1, 0, 0, 1, layer.left ?? 0, (layer.top ?? 0) + (data.style?.fontSize || 16)];
  let commands;
  try { commands = composeText(measure.getContext("2d"), data, box); }
  finally { releaseCanvas(measure); }
  const bounds = rasterBounds(commands, matrix, box, page);
  if (!bounds) return null;
  const canvas = canvasOf(bounds.width, bounds.height);
  const context = canvas.getContext("2d");
  context.translate(-bounds.x, -bounds.y);
  context.transform(...matrix);
  if (box) {
    context.beginPath();
    context.rect(box.x, box.y, box.width, box.height);
    context.clip();
  }
  for (const { text, x, y, width, font } of commands) {
    context.save();
    setFont(context, font);
    context.translate(x, y);
    context.scale(font.horizontal, font.vertical);
    context.fillStyle = font.color;
    if (font.style.strokeFlag && font.style.outlineWidth > 0) {
      context.strokeStyle = font.stroke;
      context.lineWidth = font.style.outlineWidth;
      context.strokeText(text, 0, 0);
    }
    if (font.style.fillFlag !== false) context.fillText(text, 0, 0);
    if (font.style.underline) context.fillRect(0, font.size * .09, width / font.horizontal, Math.max(1, font.size / 18));
    if (font.style.strikethrough) context.fillRect(0, -font.size * .3, width / font.horizontal, Math.max(1, font.size / 18));
    context.restore();
  }
  return { ...bounds, canvas };
}
