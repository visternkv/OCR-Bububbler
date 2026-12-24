import { assets, canvasOf, loadScript, pageFileFormat, photoshopFormat, releaseCanvas } from "./assets.mjs";
import { balloonForInk, findBalloons, inBalloon, lightInkContrast, luminance, TRANSLUCENT_BALLOON_ALPHA } from "./balloons.mjs";
import { captionEraseMask } from "./caption-text.mjs";
import { characterFor, setCharacterContext, verticalPosition } from "./character-style.mjs";
import { fontFor } from "./font-library.mjs";
import { colorDifference } from "./ink-contrast.mjs";
import { ascentWithoutYoDots, automaticBalloonBox, BALLOON_COVERAGE_TARGET, balloonCoverageCost, centerInk, fitBlock, LETTERING_BLOCK_SHAPE, textBlockFrame, widthWithOverhang, wrapText } from "./lettering-block.mjs";
import { drawEffectLettering, letteringStyles, renderEffectLettering } from "./lettering-effects.mjs";
import { gradientBrush, gradientDirection, gradientHasTransparency, normalizeGradient } from "./lettering-gradient.mjs";
import { hasHandwrittenLettering } from "./lettering-style.mjs";
import { assignNumbers, clamp, comparePhraseNumbers, hasNumber, hasOriginal, isDottedPunctuation, limitRect, localNumber, makeSpot, numberLabel, overlapRatio, padRect, punctuationText, readingOrder, rect, translationFor, unionRects } from "./model.mjs";
import { hasWrittenText, isSingleDigit } from "./ocr-language.mjs";
import { narrationTrackEraseMask } from "./narration-ocr.mjs";
import { findBalloonAround, scanPage, scanRegion, scanSelection, sortText, visibleTextInk } from "./ocr.mjs";
import { checkPageDimensions, inspectRaster, MAX_PAGE_FILE_SIZE, readRaster } from "./page-image.mjs";
import { defaultTransform, frameBounds, frameFromGuide, rotateFrame, transformedFrame } from "./phrase-transform.mjs";
import { describePsdLayers, hasLayerChanges, hiddenLayerKeys, layerKey, layerVisible, renderLayerArtwork, sourceLayersForExport } from "./psd-layers.mjs";
import { psdFirstWordSize } from "./psd-text.mjs";
import { DEFAULT_TYPE_SIZE, MAX_AUTO_TYPE_SIZE, MAX_TYPE_SIZE, MIN_AUTO_TYPE_SIZE, MIN_TYPE_SIZE, TITLE_TEMPLATES, fontIdFor, pointScale, typeFor, typeFromLayerName, typesForTemplate } from "./typography.mjs";
import { yieldToBrowser } from "./workload.mjs";

export { canvasOf } from "./assets.mjs";

const koreanFont = 'NotoKorean, "Noto Sans CJK KR", "Apple SD Gothic Neo", sans-serif';
const darkInk = "#1d1920";
const lightInk = "#fbf5ff";
const demoOriginalInk = "#211a26";
const balloonColor = balloon => balloon && !balloon.caption && !balloon.narration ? "rgb(" + balloon.color.join(",") + ")" : null;
const MAX_NEIGHBOR_TYPE_CHANGE = 7;
const letteringInputs = ["box", "inkBoxes", "balloon", "layoutBox", "placement", "customBox", "sharedBalloon", "align",
  "type", "typeHint", "handwrittenLettering", "source", "original", "size", "preservedAutoSize", "firstWordSize", "vertical", "recommendedSize", "strokeWidth", "character"];
let letteringCache = new WeakMap();

function rgbFromHex(hex) {
  const rgb = Number.parseInt(hex.slice(1), 16);
  return { r: (rgb >> 16) & 255, g: (rgb >> 8) & 255, b: rgb & 255 };
}

export function letteringPaint(spot, fillColors) {
  const { strokeGradient } = spot;
  const fillGradient = fillColors ? null : spot.fillGradient;
  let fillColor = spot.fillColor;
  if (fillColors) {
    const selectedColor = fillColor?.toLowerCase();
    fillColor = Object.hasOwn(fillColors, selectedColor) ? selectedColor : Object.keys(fillColors)[0];
  }
  const fill = (fillGradient?.colorStops?.[0]?.color ?? fillGradient?.start) || fillColor || "#000000";
  const { r, g, b } = rgbFromHex(fill);
  return {
    fill,
    stroke: (strokeGradient?.colorStops?.[0]?.color ?? strokeGradient?.start) || spot.strokeColor
      || (luminance(r, g, b) >= 128 ? darkInk : lightInk),
    width: spot.strokeWidth ?? 0,
    fillGradient,
    strokeGradient,
  };
}

export function invalidateLettering() {
  letteringCache = new WeakMap();
}

async function getPsd() {
  await loadScript("vendor/ag-psd.js");
  return globalThis.agPsd;
}

function boundsFromText(layer, width, height) {
  const clipped = box => [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 1 && box.height > 1
    ? limitRect(box, width, height) : null;
  const bitmap = clipped(rect(layer.left, layer.top, layer.right - layer.left, layer.bottom - layer.top));
  const text = layer.text;
  const matrix = text.transform ?? [1, 0, 0, 1, 0, 0];
  for (const bounds of [text.boundingBox, text.bounds]) {
    if (!bounds) continue;
    const points = [];
    for (const x of [bounds.left?.value, bounds.right?.value]) {
      for (const y of [bounds.top?.value, bounds.bottom?.value]) {
        points.push(rect(matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5], 0, 0));
      }
    }
    const glyphs = clipped(unionRects(points));
    // A layer bitmap can include padding or effects outside its actual text box.
    if (glyphs && (!bitmap || overlapRatio(glyphs, bitmap) >= .78 && glyphs.width * glyphs.height < bitmap.width * bitmap.height * .9)) {
      return glyphs;
    }
  }
  return bitmap;
}

function visibleTextLayers(layers, width, height, visibility, page = null, spots = [], parent = "", effectsGroup = false) {
  for (const [index, layer] of (layers ?? []).entries()) {
    const key = layerKey(parent, index);
    if (page?.deletedLayers?.has(key) || !layerVisible(layer, key, visibility) || layer.opacity === 0) continue;
    const soundEffect = effectsGroup || /(?:^|[\s_.()\[\]-])(?:звуки?|эффекты?|sound[ _-]?effects?|sfx|효과음)(?=$|[\s_.()\[\]-])/iu.test(layer.name ?? "");
    if (layer.children) visibleTextLayers(layer.children, width, height, visibility, page, spots, key, soundEffect);
    const edited = page?.layerTextEdits?.get(key);
    const data = edited ?? layer.text;
    const text = data?.text?.replace(/\r\n?/gu, "\n").trim();
    if (!text || (!hasWrittenText(text) && !punctuationText(text))) continue;
    const ink = edited ? page.layerTextBounds?.get(key) : boundsFromText(layer, width, height);
    if (!ink || ink.width < 2 || ink.height < 2) continue;
    spots.push({ original: text, ink, source: "layer", layerKey: key, soundEffect, vertical: layer.text.orientation === "vertical",
      firstWordSize: psdFirstWordSize(data), preferredNumber: localNumber(layer.name), typeHint: typeFromLayerName(layer.name) });
  }
  return spots;
}

async function inspectPsd(file, signal) {
  signal?.throwIfAborted();
  const format = pageFileFormat(file);
  if (!photoshopFormat(format)) throw new Error("Выберите файл PSD или PSB.");
  const label = format.toUpperCase();
  if (file.size > MAX_PAGE_FILE_SIZE) throw new Error("Размер " + label + " должен быть до 240 МБ.");
  const header = new DataView(await file.slice(0, 26).arrayBuffer());
  const version = format === "psb" ? 2 : 1;
  if (header.byteLength < 26 || header.getUint32(0) !== 0x38425053 || header.getUint16(4) !== version) {
    throw new Error("Это не " + label + "-файл Photoshop.");
  }
  return checkPageDimensions(header.getUint32(18), header.getUint32(14), format);
}

export async function canLoadPagesTogether(first, second, maxPixels, signal) {
  if (first.size + second.size > MAX_PAGE_FILE_SIZE) return false;
  const inspect = async file => {
    const format = pageFileFormat(file);
    if (!format) throw new Error("Выберите файл PSD, PSB, PNG или JPG.");
    return photoshopFormat(format) ? inspectPsd(file, signal) : inspectRaster(file, format, signal);
  };
  try {
    const [a, b] = await Promise.all([inspect(first), inspect(second)]);
    return a + b <= maxPixels;
  } catch {
    return false;
  }
}

async function readPSD(file, progress, layered = false, signal) {
  await inspectPsd(file, signal);
  signal?.throwIfAborted();
  const label = pageFileFormat(file).toUpperCase();
  progress?.("Читаем слои " + label, 12);
  const psdLib = await getPsd();
  const buffer = await file.arrayBuffer();
  await yieldToBrowser();
  signal?.throwIfAborted();
  let psd;
  try {
    psd = psdLib.readPsd(buffer, {
      skipLayerImageData: !layered,
      skipCompositeImageData: layered,
      useRawData: layered,
      skipThumbnail: true,
      skipLinkedFilesData: !layered,
      imageResourcesWhitelist: ["resolutionInfo"],
      totalMemoryLimit: 256 * 1024 * 1024,
    });
  } catch (error) {
    console.error(error);
    throw new Error("Не удалось прочитать " + label + ". Пересохраните его в режиме RGB с включённой совместимостью.");
  }
  if (!layered && !psd.canvas) throw new Error("В " + label + " нет совмещённого изображения. Сохраните файл с включённой совместимостью Photoshop.");
  return psd;
}

export async function loadPSDSource(file, signal) {
  return (await readPSD(file, null, false, signal)).canvas;
}

export async function loadPageSource(file, signal) {
  const format = pageFileFormat(file);
  if (!format) throw new Error("Выберите файл PSD, PSB, PNG или JPG.");
  return photoshopFormat(format) ? loadPSDSource(file, signal) : readRaster(file, format, null, signal);
}

async function recognizeLoadedPage(page, progress, session, options) {
  let endScan;
  try {
    options?.signal?.throwIfAborted();
    endScan = options?.onScanStart?.();
    return Object.assign(page, await recognizePage(page, progress, session, options));
  } catch (error) {
    releaseCanvas(page.source);
    throw error;
  } finally {
    endScan?.();
  }
}

export async function loadPSD(file, progress = () => {}, session = null, options) {
  options?.signal?.throwIfAborted();
  const psd = await readPSD(file, progress, false, options?.signal);
  const { canvas: source, width, height } = psd;
  const layers = visibleTextLayers(psd.children, width, height);
  const page = {
    name: file.name, file, format: pageFileFormat(file), source, width, height, layers, demo: false,
    resolution: psd.imageResources?.resolutionInfo,
    psdLayers: describePsdLayers(psd.children), layerVisibility: new Map(), layerTextEdits: new Map(), deletedLayers: new Set(),
  };
  return recognizeLoadedPage(page, progress, session, options);
}

export async function loadPage(file, progress = () => {}, session = null, options) {
  const format = pageFileFormat(file);
  if (!format) throw new Error("Выберите файл PSD, PSB, PNG или JPG.");
  if (photoshopFormat(format)) return loadPSD(file, progress, session, options);
  const source = await readRaster(file, format, progress, options?.signal ?? session?.signal);
  const page = { name: file.name, file, format, source, width: source.width, height: source.height, demo: false };
  return recognizeLoadedPage(page, progress, session, options);
}

export async function renderPsdLayers(page, visibility, signal, textEdits = page.layerTextEdits, deletedLayers = page.deletedLayers) {
  const unchanged = { layerArtwork: null, layerApproximate: false, layerTextBounds: null };
  if (!visibility.size && !textEdits?.size && !deletedLayers?.size) return { ...unchanged, layerData: page.layerData };
  const psdLib = await getPsd();
  // Decode layer pixels only when needed for display. Retain the compressed channels for export.
  const layerData = page.layerData ?? await readPSD(page.file, null, true, signal);
  if (!visibility.size && !deletedLayers?.size) {
    const hidden = hiddenLayerKeys(page.psdLayers, visibility);
    if ([...textEdits.keys()].every(key => hidden.has(key))) return { ...unchanged, layerData };
  }
  const { artwork, approximate, textBounds } = await renderLayerArtwork(psdLib, page, layerData, visibility, signal, textEdits, deletedLayers);
  return { layerData, layerArtwork: artwork, layerApproximate: approximate, layerTextBounds: textBounds };
}

function ocrInputForPage(page) {
  const { layerArtwork, layerData, layerVisibility, width, height } = page;
  const source = layerArtwork ?? page.source;
  const layers = layerArtwork && layerData ? visibleTextLayers(layerData.children, width, height, layerVisibility, page) : (page.layers ?? []);
  return { source, layers };
}

async function scanOcrInput({ source, layers }, progress, session, options, signal) {
  try {
    return await scanPage(source, layers, progress, session, options);
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(error);
    return { regions: [], layers: [], lines: [], ocrError: true };
  }
}

export async function recognizePage(page, progress, session = null, options) {
  const signal = options?.signal ?? session?.signal;
  signal?.throwIfAborted();
  const input = ocrInputForPage(page);
  const result = await scanOcrInput(input, progress, session, options, signal);
  const ocrError = result.ocrError || Boolean(input.source.getContext("2d")?.isContextLost?.());
  const { regions, layers, lines } = result;
  progress("Собираем реплики", 97);
  await yieldToBrowser();
  signal?.throwIfAborted();
  const spots = assignNumbers(readingOrder(prepareSpots(input.source, layers, lines, options?.language)));
  const method = layers.length && lines.length ? "mixed" : layers.length ? "layer" : "ocr";
  const readRegions = new Set([...layers, ...lines].map(line => line.balloon));
  const possibleText = regions.some(region => !region.narration && !readRegions.has(region) && region.quality >= .85
    && region.lines.some(track => track.width >= track.height * 1.5 && track.height >= 7));
  return { spots, method, ocrError, needsRetry: ocrError || possibleText,
    ...(options?.reportRejectedArtwork && { rejectedArtwork: result.rejectedArtwork ?? [], rejectedDigits: result.rejectedDigits ?? [] }) };
}

export function matchesRejectedArtwork(spot, result) {
  if (result.ocrError || spot.source !== "ocr" || spot.originalEdited || spot.customBox || spot.layoutBox || spot.transform || spot.textFrame || spot.placement) return false;
  const rejected = isSingleDigit(spot.original) ? result.rejectedDigits
    : spot.balloon?.narration || spot.balloon?.caption ? result.rejectedArtwork : null;
  if (!rejected?.length) return false;
  const samePlace = (box, ink) => {
    const a = box.width * box.height;
    const b = ink.width * ink.height;
    return overlapRatio(box, ink) * Math.min(a, b) >= Math.max(a, b) * .62;
  };
  return Boolean(spot.inkBoxes?.length) && spot.inkBoxes.every(({ box, layerKey }) => layerKey == null
    && rejected.some(ink => samePlace(box, ink))
    && !result.spots.some(fresh => fresh.inkBoxes.some(entry => samePlace(box, entry.box))));
}

function prepareSpots(source, layers, readLines, ocrLanguage) {
  const { width, height } = source;
  const groups = [];

  for (const entry of sortText([...layers, ...readLines])) {
    const group = groups.findLast(items => {
      if (items[0].balloon !== entry.balloon) return false;
      if (!entry.preferredNumber) return true;
      return items.every(item => !item.preferredNumber || item.preferredNumber === entry.preferredNumber);
    });
    if (group) group.push(entry);
    else groups.push([entry]);
  }

  return groups.map(group => {
    const ink = unionRects(group.map(line => line.ink));
    const balloon = group[0].balloon;
    const shared = balloon && groups.some(other => other !== group && other[0].balloon === balloon);
    let box = padRect(ink, Math.max(4, ink.width * .2), Math.max(3, ink.height * .24), width, height);
    if (balloon && !shared) {
      const body = balloon.body;
      const inner = rect(body.x + body.width * .085, body.y + body.height * .1, body.width * .83, body.height * .8);
      box = limitRect(unionRects([inner, ink]), width, height);
    }
    const color = balloonColor(balloon);
    const inkBoxes = group.map(line => ({ box: line.ink, color, layerKey: line.layerKey, original: line.original, vertical: line.vertical,
      ...(line.footprint && { footprint: line.footprint }) }));
    if (balloon && !shared && group.length === 1 && overlapRatio(balloon.ink, ink) > .72) {
      const traced = unionRects([balloon.ink, ink]);
      // Include faint neighboring punctuation while keeping cleanup close to the words we read.
      if (traced.width - ink.width <= balloon.lineHeight * .7 && traced.height - ink.height <= balloon.lineHeight * .4) {
        inkBoxes[0].box = traced;
      }
    }
    const ordered = sortText(group);
    const original = ordered.map(line => line.original).join("\n");
    const firstWordSize = ordered.find(line => hasWrittenText(line.original))?.firstWordSize;
    const lineCount = original.split("\n").length;
    const confidence = group.filter(line => line.source === "ocr").map(line => line.confidence);
    const sourceType = confidence.length ? "ocr" : "layer";
    const letterHeight = group.some(line => line.vertical) ? (balloon?.lineHeight ?? ink.width) : ink.height / lineCount;
    const typeHint = group.find(line => line.typeHint)?.typeHint;
    return makeSpot({
      original,
      source: sourceType,
      ...(group.length === 1 && group[0].tightWord && { tightWord: true }),
      ocrLanguage: sourceType === "ocr" ? ocrLanguage : undefined,
      box,
      inkBoxes,
      balloon,
      sharedBalloon: Boolean(shared),
      vertical: group.some(line => line.vertical),
      preferredNumber: group.find(line => line.preferredNumber)?.preferredNumber,
      typeHint,
      handwrittenLettering: !typeHint && hasHandwrittenLettering(source, balloon, group),
      firstWordSize,
      recommendedSize: Math.min(box.height * .68, box.width * .22, letterHeight * 1.08),
      confidence: confidence.length ? Math.min(...confidence) : null,
    });
  });
}

export async function readRegion(source, box, balloon = null, options) {
  const { lines, region } = await scanRegion(source, box, balloon, options);
  if (!lines.length) return null;
  return {
    original: lines.map(line => line.original).join("\n"),
    ocrLanguage: options?.language,
    confidence: Math.min(...lines.map(line => line.confidence)),
    firstWordSize: lines.find(line => hasWrittenText(line.original))?.firstWordSize,
    inkBoxes: lines.map(line => ({ box: line.ink, color: balloonColor(region), original: line.original, vertical: line.vertical,
      ...(line.footprint && { footprint: line.footprint }) })),
    balloon: region,
    handwrittenLettering: hasHandwrittenLettering(source, region, lines),
  };
}

export async function readPageRegion(page, box, balloon, options) {
  return readRegion(page.layerArtwork ?? page.source, box, balloon, options);
}

export async function readPageSelection(page, box, options) {
  const source = page.layerArtwork ?? page.source;
  const lines = await scanSelection(source, box, options);
  return readingOrder(prepareSpots(source, [], lines, options?.language).map(spot => ({ ...spot, source: "manual" })));
}

function currentLayerInk(page, entry) {
  const edit = page.layerTextEdits?.get(entry.layerKey);
  if (!edit) return entry;
  const box = page.layerTextBounds?.get(entry.layerKey);
  return box ? { ...entry, box, original: edit.text.trim() } : null;
}

export function visibleSpots(page) {
  if (page.demo) return page.spots;
  const source = page.layerArtwork ?? page.source;
  const hidden = page.layerVisibility?.size || page.deletedLayers?.size
    ? hiddenLayerKeys(page.psdLayers, page.layerVisibility, page.deletedLayers) : null;
  return page.spots.flatMap(spot => {
    if (!hasNumber(spot) || !hasOriginal(spot) || (spot.customBox && !spot.inkBoxes?.length)) return [spot];
    const entries = spot.inkBoxes ?? [{ box: spot.box }];
    const inkBoxes = entries.map(entry => currentLayerInk(page, entry)).filter(entry => {
      if (!entry) return false;
      if (hidden?.has(entry.layerKey)) return false;
      const original = entry.original ?? spot.original;
      const dotted = isDottedPunctuation(original);
      const needsBalloon = spot.source !== "manual" || dotted;
      const outline = spot.balloon?.enclosingBounds ?? spot.balloon?.bounds;
      const checkArtwork = page.layerArtwork && (spot.balloon?.caption || spot.balloon?.narration);
      const balloon = needsBalloon || checkArtwork ? findBalloonAround(source, entry.box, {
        outline, dotted, burst: spot.balloon?.burst, caption: spot.balloon?.caption, narration: spot.balloon?.narration,
        vertical: spot.balloon?.vertical, footprint: entry.footprint, slope: spot.balloon?.slope,
        outlineSeed: spot.balloon?.outlineSeed,
      }) : spot.balloon;
      if (needsBalloon && !balloon) return false;
      return visibleTextInk(source, { ink: entry.box, original, source: entry.layerKey == null ? spot.source : "layer",
        vertical: entry.vertical ?? spot.vertical }, balloon);
    });
    if (!inkBoxes.length) return [];
    if (inkBoxes.length === entries.length && inkBoxes.every((entry, index) => entry === entries[index])) return [spot];
    const original = spot.originalEdited ? spot.original : inkBoxes.map(entry => entry.original ?? spot.original).join("\n");
    return [{ ...spot, original, inkBoxes }];
  });
}

function resizedTextFrame(spot) {
  return spot.transform?.frame ? frameFromGuide(spot.transform.frame, textBlockFrame(spot)) : null;
}

function frameChangesSize(frame) {
  return Boolean(frame && (Math.abs(frame.width - 1) > 1e-6 || Math.abs(frame.height - 1) > 1e-6));
}

function naturalLettering(context, text, spot, resolution, template) {
  const unframed = spot.transform?.frame || spot.textFrame
    ? { ...spot, transform: spot.transform?.frame ? null : spot.transform, textFrame: null } : spot;
  return layoutText(context, text, unframed, { resolution, template });
}

function innerTextLayout(context, text, spot, options) {
  const legacy = spot.transform && !spot.transform.frame
    ? layoutText(context, text, { ...spot, textFrame: null }, options) : null;
  const outer = letteringFrame(spot, legacy);
  const frame = frameFromGuide(spot.textFrame, outer);
  if (!legacy) return { frame, box: frame };

  // Retain the glyph scaling used by older transforms when laying out the inner box.
  const [a, b, c, d] = letteringMatrix(spot, legacy);
  const width = frame.width / Math.hypot(a, b);
  const height = frame.height / Math.hypot(c, d);
  return {
    frame, outer, points: legacy.points,
    box: rect(frame.x + (frame.width - width) / 2, frame.y + (frame.height - height) / 2, width, height),
  };
}

function inkBoundsFor(context, layout, align, ascent, descent, outline = 0) {
  const { box, lines, x, firstY, leading, horizontal, vertical, scale, shift, points, character } = layout;
  const anchor = align === "center" ? .5 : align === "right" ? 1 : 0;
  const size = points * scale.y;
  const thickness = Math.max(1, size / 18);
  const ink = lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    const metrics = context.measureText(line);
    const left = x - metrics.width * anchor * horizontal;
    const baseline = firstY + index * leading - shift * scale.y;
    const top = metrics.actualBoundingBoxAscent ?? ascent / vertical;
    const bottom = metrics.actualBoundingBoxDescent ?? descent / vertical;
    const glyphs = rect(left - ((metrics.actualBoundingBoxLeft ?? 0) + outline) * horizontal,
      baseline - (top + outline) * vertical,
      ((metrics.actualBoundingBoxLeft ?? 0) + (metrics.actualBoundingBoxRight ?? metrics.width) + 2 * outline) * horizontal,
      (top + bottom + 2 * outline) * vertical);
    const rule = offset => rect(left, baseline + offset * size * vertical, metrics.width * horizontal, thickness * vertical);
    return [glyphs, ...(character.underline ? [rule(.1)] : []), ...(character.strike ? [rule(-.3)] : [])];
  });
  return ink.length ? unionRects(ink) : box;
}

export function preservedPointSize(spot, text) {
  const saved = spot.preservedAutoSize;
  return saved && saved.text === text?.trim() ? saved.points : null;
}

function recognizedTextCenter(spot) {
  const lines = spot.inkBoxes?.filter(({ box }) => box?.width > 0 && box.height > 0
    && [box.x, box.y, box.width, box.height].every(Number.isFinite));
  if (!lines?.length) return null;
  // Standalone punctuation can be far from the core of a block of words.
  const written = lines.filter(line => hasWrittenText(line.original ?? ""));
  const boxes = (written.length ? written : lines).map(line => line.box);
  const bounds = unionRects(boxes);
  let length = 0;
  let center = 0;
  for (const box of boxes) {
    const span = spot.vertical ? box.height : box.width;
    center += span * ((spot.vertical ? box.y : box.x) + span / 2);
    length += span;
  }
  return spot.vertical ? { x: bounds.x + bounds.width / 2, y: center / length }
    : { x: center / length, y: bounds.y + bounds.height / 2 };
}

export function layoutText(context, text, spot, { original = false, resolution, autoPoints, template = "" } = {}) {
  const preserved = original ? null : preservedPointSize(spot, text);
  const inner = !original && spot.textFrame ? innerTextLayout(context, text, spot, { resolution, autoPoints, template }) : null;
  const frame = inner?.box ?? (!original && frameChangesSize(spot.transform?.frame) ? resizedTextFrame(spot) : null);
  const balloonFit = original || frame ? null : automaticBalloonBox(spot);
  const box = original ? spot.box : frame ?? spot.layoutBox ?? spot.placement?.frame ?? balloonFit?.box ?? spot.box;
  const fittingSpot = box === spot.box ? spot : { ...spot, box };
  const type = original ? null : typeFor(spot, text, template);
  const fillColors = typesForTemplate(template)[type]?.fillColors ?? null;
  // The editable text bounds have their full width available on every line.
  const shape = original || inner ? null : LETTERING_BLOCK_SHAPE;
  const face = original ? null : fontFor(fontIdFor(spot, text, template));
  const character = original ? null : characterFor(spot, text, template);
  const scriptScale = !character || character.script === "normal" ? 1 : .65;
  const horizontalScale = character ? character.width / 100 * scriptScale : 1;
  const vertical = character ? character.height / 100 * scriptScale : 1;
  const scriptShift = character?.script === "super" ? .33 : character?.script === "sub" ? -.18 : 0;
  if (character?.caps === "upper") text = text.toLocaleUpperCase("ru");
  const scale = original ? { x: 1, y: 1 } : pointScale(resolution);
  const horizontal = horizontalScale * scale.x / scale.y;
  const outline = original ? 0 : (spot.strokeWidth ?? 0) * scale.y;
  const proportional = spot.recommendedSize ?? Math.min(box.height * .68, box.width * .18);
  const maxWidth = Math.max(1, box.width * .94 / horizontal);
  const sample = text.slice(0, 3600).replace(/\n/gu, " ");
  context.textAlign = "left";
  context.textBaseline = "alphabetic";
  const fontAt = size => original ? `600 ${size}px ${koreanFont}`
    : `${character.italic ? "italic" : face.style} ${character.bold ? 700 : face.weight} ${size}px ${face.css}`;

  function measure(points) {
    const size = points * scale.y;
    const font = fontAt(size);
    const letterSpacing = character ? character.tracking / 1000 * size : 0;
    const shift = character ? character.shift + scriptShift * points : 0;
    const leading = character?.leading != null ? character.leading * scale.y : size * vertical * 1.18;
    const style = { font, character, letterSpacing, points, leading, shift, type, face, fillColors, scale, horizontalScale, horizontal, vertical,
      shape, box, outline, wrapWidth: maxWidth, guideCoverage: balloonFit?.coverage,
      ...(inner && { textFrame: inner.frame, legacyOuterFrame: inner.outer }) };
    setCharacterContext(context, style);
    const metrics = context.measureText(sample);
    const ascent = original ? size * .83 : Math.max(size * .65, metrics.actualBoundingBoxAscent || 0) * vertical;
    const descent = original ? size * .17 : Math.max(size * .13, metrics.actualBoundingBoxDescent || 0) * vertical;
    return { style, ascent, descent };
  }

  function withBounds(layout, ascent, descent, width) {
    if (frame) {
      const bounds = inkBoundsFor(context, layout, spot.align, ascent, descent);
      const clipped = bounds.x < box.x - .25 || bounds.y < box.y - .25
        || bounds.x + bounds.width > box.x + box.width + .25 || bounds.y + bounds.height > box.y + box.height + .25;
      return { ...layout, inkBounds: bounds, bounds, clipped };
    }
    const shift = layout.shift * scale.y;
    if (layout.inkBounds) {
      const bounds = { ...layout.inkBounds, y: layout.inkBounds.y - shift };
      return { ...layout, inkBounds: bounds, bounds, clipped: layout.clipped || bounds.y < box.y || bounds.y + bounds.height > box.y + box.height };
    }
    const left = spot.align === "left" ? layout.x : spot.align === "right" ? layout.x - width : layout.x - width / 2;
    const top = layout.firstY - ascent - shift;
    const x = Math.max(box.x, left);
    const y = Math.max(box.y, top);
    const right = Math.min(box.x + box.width, left + width);
    const bottom = Math.min(box.y + box.height, top + (layout.lines.length - 1) * layout.leading + ascent + descent);
    return { ...layout, bounds: rect(x, y, Math.max(1, right - x), Math.max(1, bottom - y)),
      ...(!original && { inkBounds: inkBoundsFor(context, layout, spot.align, ascent, descent) }) };
  }

  function wrapped({ style, ascent, descent }) {
    const widthOf = frame ? line => widthWithOverhang(context, line) : line => context.measureText(line).width;
    const lines = wrapText(context, text, maxWidth, widthOf);
    const height = (lines.length - 1) * style.leading + ascent + descent;
    const x = { left: box.x + box.width * .03, center: box.x + box.width / 2, right: box.x + box.width * .97 }[spot.align];
    const available = original ? box.height - height : Math.max(0, box.height - height);
    const position = verticalPosition(character?.verticalAlign);
    let firstY = box.y + available * position + ascent;
    if (!original && position === .5 && available > 0) {
      const inkAscent = ascent / vertical;
      const centeringAscent = Math.max(style.points * scale.y * .65, ascentWithoutYoDots(context, sample, inkAscent));
      const dotHeight = Math.max(0, (inkAscent - centeringAscent) * vertical);
      firstY -= Math.min(available, dotHeight) / 2;
    }
    const clipped = !original || lines.length * style.leading > box.height
      || lines.some(line => widthOf(line) > maxWidth);
    const width = Math.max(1, ...lines.map(widthOf)) * horizontal;
    return withBounds({ ...style, lines, x, firstY, clipped }, ascent, descent, width);
  }

  if (original) {
    for (let points = clamp(Math.round(proportional), 5, 800); ; points -= 1) {
      const layout = wrapped(measure(points));
      if (!layout.clipped || points === 5) return layout;
    }
  }

  // Let auto-sizing try smaller type before splitting a word across lines.
  const keepWords = balloonFit?.centered === true && !spot.size
    && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text);
  function fitted({ style, ascent, descent }, tryOffsets = false, withoutWordBreaks = keepWords) {
    const fit = fitBlock(context, text, fittingSpot, {
      shape, horizontal, vertical, verticalAlign: character.verticalAlign, ascent, descent,
      leading: style.leading, targetArea: balloonFit?.area, enclosed: Boolean(balloonFit || frame), tryOffsets,
      keepWords: withoutWordBreaks, splitToNarrowBands: Boolean(frame && tryOffsets), wrapToWidth: Boolean(inner),
    });
    return fit ? withBounds({ ...style, ...fit }, ascent, descent, fit.width) : null;
  }

  function finish(layout) {
    if (layout.clipped || layout.shift || frame || spot.transform || spot.customBox || spot.layoutBox || spot.placement
      || spot.align !== "center" || verticalPosition(character.verticalAlign) !== .5) return layout;
    const center = recognizedTextCenter(spot);
    if (!center) return layout;
    // The layout guide sets the wrap. For placement, use the available balloon body.
    const placement = balloonFit ? { ...spot, box: spot.balloon.body } : fittingSpot;
    const limits = placement.box;
    const x = clamp(center.x, limits.x, limits.x + limits.width);
    const y = clamp(center.y, limits.y, limits.y + limits.height);
    // Place the finished lines without choosing a different point size or wrap.
    setCharacterContext(context, layout);
    const ascent = layout.points * scale.y * .65 * vertical;
    const descent = layout.points * scale.y * .13 * vertical;
    const aligned = centerInk(context, placement, layout, {
      shape: balloonFit ? null : shape, horizontal, vertical, verticalAlign: character.verticalAlign, ascent, descent,
      leading: layout.leading, outline,
    }, { x, y });
    return aligned && aligned !== layout ? { ...aligned, bounds: aligned.inkBounds } : layout;
  }

  const autoSize = TITLE_TEMPLATES[template]?.autoSize;
  const maxAutoPoints = Math.min(autoSize?.max ?? MAX_AUTO_TYPE_SIZE, MAX_AUTO_TYPE_SIZE);
  const minAutoPoints = Math.min(autoSize?.min ?? MIN_AUTO_TYPE_SIZE, maxAutoPoints);
  let fixed = spot.size || preserved || autoPoints;
  if (!fixed && spot.firstWordSize) {
    const { fontSize, inkHeight } = spot.firstWordSize;
    if (fontSize) {
      fixed = Math.round(fontSize / (spot.vertical ? scale.x : scale.y));
    } else if (inkHeight) {
      // Match the visible height using the selected font's capital height.
      setCharacterContext(context, { font: fontAt(100), character });
      const metrics = context.measureText("Н");
      const height = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent || 72;
      fixed = Math.round(inkHeight * 100 / height / scale.y);
    }
    if (fixed > 40) fixed = Math.round(fixed * 60 / 100);
    fixed = Math.max(MIN_TYPE_SIZE, fixed);
  }
  fixed ||= frame && (inner?.points ?? naturalLettering(context, text, spot, resolution, template).points);
  const preferred = fixed ? clamp(fixed, MIN_TYPE_SIZE, spot.size ? MAX_TYPE_SIZE : MAX_AUTO_TYPE_SIZE)
    : clamp(Math.round(proportional / scale.y), autoSize?.min ?? DEFAULT_TYPE_SIZE, maxAutoPoints);
  const starting = measure(preferred);
  const first = fitted(starting);
  if (fixed) return finish(first ?? fitted(starting, true) ?? (keepWords ? fitted(starting, true, false) : null) ?? wrapped(starting));
  if (balloonFit && text.trim()) {
    let best = first;
    const measured = new Set([preferred]);
    function evaluate(points) {
      if (measured.has(points)) return points === preferred ? first : null;
      measured.add(points);
      const trial = fitted(measure(points));
      if (trial && (!best || distance(trial) < distance(best))) best = trial;
      return trial;
    }
    const distance = layout => balloonCoverageCost(layout.coverage) + layout.breakPenalty * .18
      + 3 * (layout.centerOffset ?? 1);
    let low = first && first.coverage < BALLOON_COVERAGE_TARGET ? preferred + 1 : minAutoPoints;
    let high = !first || first.coverage >= BALLOON_COVERAGE_TARGET ? preferred - 1 : maxAutoPoints;
    while (low <= high) {
      const points = Math.floor((low + high) / 2);
      const trial = evaluate(points);
      if (trial && trial.coverage < BALLOON_COVERAGE_TARGET) low = points + 1;
      else high = points - 1;
    }
    const center = best?.points ?? low;
    // Line breaks can change coverage abruptly between adjacent point sizes.
    for (let points = Math.max(minAutoPoints, center - 3); points <= Math.min(maxAutoPoints, center + 3); points += 1) {
      evaluate(points);
    }
    if (best && (best.coverage < BALLOON_COVERAGE_TARGET - .045 || best.breakPenalty)) {
      const start = Math.max(minAutoPoints, best.points - (best.breakPenalty ? 5 : 2));
      const end = Math.min(maxAutoPoints, best.points + 4);
      for (let points = start; points <= end; points += 1) {
        const trial = fitted(measure(points), true);
        if (trial && distance(trial) < distance(best)) best = trial;
      }
    }
    if (best) {
      setCharacterContext(context, best);
      return finish(best);
    }
    const smallest = measure(minAutoPoints);
    return finish((keepWords ? fitted(smallest, true, false) : null) ?? wrapped(smallest));
  }
  if (first) return finish(first);

  let lower = minAutoPoints;
  let upper = preferred;
  const smallest = measure(lower);
  let best = fitted(smallest);
  if (!best) return wrapped(smallest);
  while (upper - lower > 1) {
    const points = Math.floor((upper + lower) / 2);
    const layout = fitted(measure(points));
    if (layout) {
      best = layout;
      lower = points;
    } else {
      upper = points;
    }
  }
  setCharacterContext(context, best);
  return finish(best);
}

export function planLettering(context, jobs, template = "") {
  const entries = jobs.flatMap(({ page, translations }) => page.spots.flatMap(spot => {
    const text = translationFor(translations, spot);
    if (!text) return [];
    const { resolution } = page;
    const inputs = [text, resolution, template, ...letteringInputs.map(key => spot[key])];
    let cached = letteringCache.get(spot);
    if (!cached || inputs.some((value, index) => value !== cached.inputs[index])) {
      cached = { inputs, natural: naturalLettering(context, text, spot, resolution, template) };
      letteringCache.set(spot, cached);
    }
    return [{ spot, text, resolution, cached, points: cached.natural.points, balanceSize: !spot.size && !spot.firstWordSize,
      preserved: preservedPointSize(spot, text) !== null }];
  })).sort((a, b) => comparePhraseNumbers(a.spot.number, b.spot.number));

  // Balance only sizes estimated from the text frame.
  for (const step of [1, -1]) {
    const start = step === 1 ? 1 : entries.length - 2;
    for (let i = start; i >= 0 && i < entries.length; i += step) {
      const current = entries[i];
      const previous = entries[i - step];
      if (current.balanceSize && !current.preserved && previous.balanceSize) {
        current.points = Math.min(current.points, previous.points + MAX_NEIGHBOR_TYPE_CHANGE);
      }
    }
  }
  return new Map(entries.map(({ spot, text, resolution, cached, points }) => {
    const { transform, textFrame } = spot;
    if (textFrame || frameChangesSize(transform?.frame)) {
      if (cached.transform !== transform || cached.textFrame !== textFrame || cached.reflowed?.points !== points) {
        cached.transform = transform;
        cached.textFrame = textFrame;
        cached.reflowed = layoutText(context, text, spot, { resolution, template, autoPoints: points });
      }
      return [spot.id, cached.reflowed];
    }
    if (points === cached.natural.points) return [spot.id, cached.natural];
    if (cached.adjusted?.points !== points) cached.adjusted = layoutText(context, text, spot, { resolution, template, autoPoints: points });
    return [spot.id, cached.adjusted];
  }));
}

function mappedFrame(box, [a, b, c, d, e, f]) {
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const width = box.width * Math.hypot(a, b);
  const height = box.height * Math.hypot(c, d);
  return { x: a * x + c * y + e - width / 2, y: b * x + d * y + f - height / 2,
    width, height, angle: Math.atan2(b, a) };
}

export function letteringFrame(spot, layout) {
  const frame = resizedTextFrame(spot);
  if (frame) return frame;
  const guide = textBlockFrame(spot);
  if (!spot.transform) return guide;
  if (layout?.legacyOuterFrame) return layout.legacyOuterFrame;
  if (layout) return mappedFrame(guide, letteringMatrix(spot, layout));
  const transform = { ...defaultTransform, ...spot.transform };
  return transformedFrame(guide, { ...transform, angle: guide.angle + transform.angle });
}

export function letteringInkFrame(spot, layout) {
  return mappedFrame(layout.inkBounds ?? layout.bounds, letteringMatrix(spot, layout));
}

export function letteringMatrix(spot, layout) {
  const guide = spot.layoutBox ?? spot.placement?.frame;
  if (!layout.textFrame && !spot.transform && !guide?.angle) return [1, 0, 0, 1, 0, 0];
  const resized = layout.textFrame ?? resizedTextFrame(spot);
  const bounds = resized ? layout.box : layout.bounds;
  let frame = resized;
  if (!frame) {
    // Older edits rotated or scaled the ink rectangle inside the layout area.
    const rotated = rotateFrame(bounds, guide);
    const transform = { ...defaultTransform, ...spot.transform };
    frame = transformedFrame(rotated, { ...transform, angle: rotated.angle + transform.angle });
  }
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const cosine = Math.cos(frame.angle);
  const sine = Math.sin(frame.angle);
  const scaleX = resized && !layout.textFrame ? 1 : frame.width / bounds.width;
  const scaleY = resized && !layout.textFrame ? 1 : frame.height / bounds.height;
  const a = cosine * scaleX;
  const b = sine * scaleX;
  const c = -sine * scaleY;
  const d = cosine * scaleY;
  return [a, b, c, d, frame.x + frame.width / 2 - a * cx - c * cy, frame.y + frame.height / 2 - b * cx - d * cy];
}

function letteringRasterBounds(context, spot, layout, matrix = letteringMatrix(spot, layout)) {
  context.save();
  setCharacterContext(context, layout);
  context.textAlign = "left";
  context.textBaseline = "alphabetic";
  const height = layout.points * layout.scale.y * layout.vertical;
  const ink = inkBoundsFor(context, layout, spot.align, .83 * height, .17 * height, layout.outline);
  context.restore();
  const bounds = rect(ink.x - 2, ink.y - 2, ink.width + 4, ink.height + 4);
  return frameBounds(mappedFrame(bounds, matrix));
}

function drawStroke(context, layout, paint, baseline, transparentFill) {
  const stroke = target => {
    target.strokeStyle = paint.strokeGradient ? gradientBrush(target, paint.strokeGradient, layout) : paint.stroke;
    target.lineJoin = "round";
    target.lineWidth = layout.outline * 2;
    for (const [index, line] of layout.lines.entries()) target.strokeText(line, 0, baseline(index));
  };
  if (!transparentFill) {
    stroke(context);
    return;
  }
  // Remove the inside half of the stroke before compositing transparent lettering.
  const bounds = layout.inkBounds ?? layout.bounds;
  const padding = layout.outline + 3;
  const left = Math.floor((bounds.x - layout.x) / layout.horizontal - padding);
  const top = Math.floor(bounds.y / layout.vertical - padding);
  const width = Math.ceil((bounds.x + bounds.width - layout.x) / layout.horizontal + padding) - left;
  const height = Math.ceil((bounds.y + bounds.height) / layout.vertical + padding) - top;
  const scale = Math.min(1, 4096 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)));
  const canvas = canvasOf(width * scale, height * scale);
  try {
    const mask = canvas.getContext("2d");
    mask.scale(canvas.width / width, canvas.height / height);
    mask.translate(-left, -top);
    setCharacterContext(mask, layout);
    mask.textAlign = context.textAlign;
    mask.textBaseline = context.textBaseline;
    stroke(mask);
    mask.globalCompositeOperation = "destination-out";
    mask.fillStyle = "#fff";
    for (const [index, line] of layout.lines.entries()) mask.fillText(line, 0, baseline(index));
    context.drawImage(canvas, left, top, width, height);
  } finally {
    releaseCanvas(canvas);
  }
}

function drawLettering(context, spot, layout, { original = false, includeStroke = true, applyOpacity = true } = {}) {
  const { box } = layout;
  context.save();
  if (!original && (layout.textFrame || spot.transform || (spot.layoutBox ?? spot.placement?.frame)?.angle)) context.transform(...letteringMatrix(spot, layout));
  if (original) {
    context.beginPath();
    context.rect(box.x, box.y, box.width, box.height);
    context.clip();
  }
  const paint = letteringPaint(spot, layout.fillColors);
  if (applyOpacity && layout.character) context.globalAlpha *= layout.character.opacity / 100;
  setCharacterContext(context, layout);
  context.textAlign = spot.align;
  context.textBaseline = "alphabetic";
  context.translate(layout.x, 0);
  context.scale(layout.horizontal, layout.vertical);
  context.fillStyle = original ? demoOriginalInk : paint.fillGradient ? gradientBrush(context, paint.fillGradient, layout) : paint.fill;
  const baseline = index => (layout.firstY + index * layout.leading - layout.shift * layout.scale.y) / layout.vertical;
  if (!original && includeStroke && layout.outline > 0) {
    drawStroke(context, layout, paint, baseline, paint.fillGradient && gradientHasTransparency(paint.fillGradient));
  }
  for (const [index, line] of layout.lines.entries()) {
    const y = baseline(index);
    context.fillText(line, 0, y);
    if (layout.character?.underline || layout.character?.strike) {
      const width = context.measureText(line).width;
      const left = spot.align === "center" ? -width / 2 : spot.align === "right" ? -width : 0;
      const size = layout.points * layout.scale.y;
      const thickness = Math.max(1, size / 18);
      if (layout.character.underline) context.fillRect(left, y + size * .1, width, thickness);
      if (layout.character.strike) context.fillRect(left, y - size * .3, width, thickness);
    }
  }
  context.restore();
}

function eraseBounds(entry, spot, width, height) {
  const originalPad = spot.source === "manual" && !spot.confidence ? 0 : clamp(Math.round(entry.box.height * .075), 1, 7);
  const pad = Math.max(originalPad, Math.ceil((spot.balloon?.outlineRadius ?? 0) * 1.5));
  const box = padRect(entry.box, pad, pad, width, height);
  const x = Math.floor(box.x);
  const y = Math.floor(box.y);
  return rect(x, y, Math.min(width - x, Math.ceil(box.x + box.width) - x),
    Math.min(height - y, Math.ceil(box.y + box.height) - y));
}

function* cleanupAreas(page, translations, editingId = null) {
  const hidden = page.layerVisibility?.size || page.deletedLayers?.size
    ? hiddenLayerKeys(page.psdLayers, page.layerVisibility, page.deletedLayers) : null;
  for (const spot of page.spots) {
    if (!spot.cover || (spot.id !== editingId && !translationFor(translations, spot))) continue;
    const original = spot.placement?.original ?? spot;
    for (const source of original.inkBoxes ?? [{ box: original.box }]) {
      const entry = currentLayerInk(page, source);
      if (!entry) continue;
      if (hidden?.has(entry.layerKey)) continue;
      const box = eraseBounds(entry, original, page.width, page.height);
      if (box.width > 0 && box.height > 0) yield { spot, original, entry, box };
    }
  }
}

function eraseBox(context, original, { box, entry, original: spot }, preserveAlpha) {
  const { width, height } = original.canvas;
  const { x, y, width: w, height: h } = box;
  if (entry.color && spot.balloon) {
    const patch = context.getImageData(x, y, w, h);
    const { color, fillAlpha, lightInk, localInk } = spot.balloon;
    const background = luminance(...color);
    const floor = lightInkContrast(background) * .5;
    for (let row = 0; row < h; row += 1) {
      for (let col = 0; col < w; col += 1) {
        if (!inBalloon(spot.balloon, x + col + .5, y + row + .5, 1)) continue;
        const offset = (row * w + col) * 4;
        if (lightInk) {
          const { data } = patch;
          if (data[offset + 3] < TRANSLUCENT_BALLOON_ALPHA) continue;
          const red = data[offset], green = data[offset + 1], blue = data[offset + 2];
          const tone = luminance(red, green, blue) - background;
          const chromatic = localInk && colorDifference(red, green, blue, color) >= Math.max(floor, Math.abs(tone) + 9);
          if (tone < floor && !chromatic) continue;
          if (fillAlpha) data[offset + 3] = fillAlpha;
        } else if (preserveAlpha && patch.data[offset + 3] !== 255) continue;
        patch.data.set(color, offset);
      }
    }
    context.putImageData(patch, x, y);
    return;
  }
  const left = Math.max(0, x - 1);
  const top = Math.max(0, y - 1);
  const right = Math.min(width - 1, x + w);
  const bottom = Math.min(height - 1, y + h);
  const topPixels = original.getImageData(x, top, w, 1).data;
  const bottomPixels = original.getImageData(x, bottom, w, 1).data;
  const leftPixels = original.getImageData(left, y, 1, h).data;
  const rightPixels = original.getImageData(right, y, 1, h).data;
  const region = spot.balloon;
  const radius = Math.ceil(region?.outlineRadius ?? 0);
  let mask = null;
  if (region?.caption) mask = captionEraseMask(original.getImageData(x, y, w, h), radius);
  if (region?.narration) {
    const track = region.tracks.find(({ box }) => overlapRatio(entry.box, box) >= .6) ?? region.tracks[0];
    mask = narrationTrackEraseMask(original.getImageData(x, y, w, h), box, track, radius);
  }
  const patch = preserveAlpha || mask ? context.getImageData(x, y, w, h) : context.createImageData(w, h);
  const verticalWeight = w / (w + h);
  for (let row = 0; row < h; row += 1) {
    const fy = (row + 1) / (h + 1);
    for (let col = 0; col < w; col += 1) {
      const fx = (col + 1) / (w + 1);
      const i = row * w + col;
      if (mask && !mask[i]) continue;
      const destination = i * 4;
      if (preserveAlpha && patch.data[destination + 3] !== 255) continue;
      for (let channel = 0; channel < (preserveAlpha ? 3 : 4); channel += 1) {
        const v = topPixels[col * 4 + channel] * (1 - fy) + bottomPixels[col * 4 + channel] * fy;
        const hValue = leftPixels[row * 4 + channel] * (1 - fx) + rightPixels[row * 4 + channel] * fx;
        patch.data[destination + channel] = v * verticalWeight + hValue * (1 - verticalWeight);
      }
    }
  }
  context.putImageData(patch, x, y);
}

export function prepareBackground(page, translations, editingId = null) {
  if (page.demo) return page.background;
  const artwork = page.layerArtwork ?? page.source;
  const areas = [...cleanupAreas(page, translations, editingId)];
  if (!areas.length) return artwork;
  const result = canvasOf(page.width, page.height);
  const context = result.getContext("2d");
  context.drawImage(artwork, 0, 0);
  const original = artwork.getContext("2d");
  for (const area of areas) eraseBox(context, original, area, hasLayerChanges(page));
  return result;
}

function drawTranslationBase(context, page, translations, background, editingId = null) {
  if (!background) return;
  context.drawImage(background, 0, 0);
  if (!page.demo) return;
  const replacements = new Map(page.spots.map(spot => [spot.placement?.original.id ?? spot.id, spot]));
  for (const spot of page.demoBalloons) {
    const replacement = replacements.get(spot.id);
    if (!replacement?.cover || (replacement.id !== editingId && !translationFor(translations, replacement))) {
      drawLettering(context, spot, layoutText(context, spot.original, spot, { original: true }), { original: true });
    }
  }
}

export function renderPage(target, page, translations, mode, background, plan = null, editingId = null) {
  if (target.width !== page.width || target.height !== page.height) {
    target.width = page.width;
    target.height = page.height;
  }
  const context = target.getContext("2d");
  const layouts = new Map();
  context.clearRect(0, 0, page.width, page.height);
  if (mode === "original") {
    context.drawImage(page.layerArtwork ?? page.source, 0, 0);
    return layouts;
  }
  drawTranslationBase(context, page, translations, background, editingId);
  plan ??= planLettering(context, [{ page, translations }]);
  for (const spot of page.spots) {
    const layout = plan.get(spot.id);
    if (!layout) continue;
    layouts.set(spot.id, layout);
    if (spot.effects) {
      drawEffectLettering(context, () => letteringRasterBounds(context, spot, layout), spot, layout,
        (surface, options) => drawLettering(surface, spot, layout, options));
    } else drawLettering(context, spot, layout);
  }
  return layouts;
}

function drawBubble(context, x, y, radiusX, radiusY, tail, flip = false) {
  context.save();
  context.translate(x, y);
  if (flip) context.scale(-1, 1);
  context.beginPath();
  context.ellipse(0, 0, radiusX, radiusY, 0, .82, 2 * Math.PI + .43);
  context.quadraticCurveTo(radiusX * .93, radiusY * .65, tail[0], tail[1]);
  context.quadraticCurveTo(radiusX * .72, radiusY * .96, radiusX * Math.cos(.82), radiusY * Math.sin(.82));
  context.closePath();
  context.fillStyle = "#fcfaf5";
  context.strokeStyle = "#302735";
  context.lineWidth = 3.7;
  context.fill();
  context.stroke();
  context.restore();
}

export const demoScript = new Map([
  [1, "Вивишка, как делишки?"],
  [2, "Я принёс дождь."],
  [3, "Вовео нахуй идео..."],
]);

export async function loadDemo() {
  const art = new Image();
  art.src = new URL("rainy-seoul.webp", assets);
  await art.decode();
  await Promise.allSettled([
    document.fonts.load("700 20px Balsamiq", "Я дождь A"),
    document.fonts.load("600 20px NotoKorean", "네가 올 줄 알았어."),
  ]);
  const width = art.naturalWidth;
  const height = art.naturalHeight;
  const source = canvasOf(width, height);
  const context = source.getContext("2d");
  context.drawImage(art, 0, 0);
  drawBubble(context, 236, 210, 180, 102, [190, 132]);
  drawBubble(context, 212, 677, 162, 78, [184, 105]);
  drawBubble(context, 225, 1197, 157, 77, [184, 104]);
  const spots = [
    makeSpot({ number: 1, box: rect(107, 146, 260, 125), layoutBox: rect(80, 158, 312, 104),
      original: "네가 올 줄 알았어.", recommendedSize: 32, source: "demo" }),
    makeSpot({ number: 2, box: rect(85, 623, 254, 105), original: "아직도 비가 오네.", recommendedSize: 39, source: "demo" }),
    makeSpot({ number: 3, box: rect(101, 1147, 250, 100), layoutBox: rect(79, 1147, 292, 100),
      original: "여기 있어도 돼.", recommendedSize: 32, source: "demo" }),
  ];
  const clean = canvasOf(width, height);
  clean.getContext("2d").drawImage(source, 0, 0);
  for (const spot of spots) drawLettering(context, spot, layoutText(context, spot.original, spot, { original: true }), { original: true });
  const demoBalloons = spots.map(spot => ({ ...spot }));
  for (const spot of spots) {
    const crop = padRect(spot.box, 78, 65, width, height);
    const pixels = context.getImageData(crop.x, crop.y, crop.width, crop.height);
    const balloon = balloonForInk(findBalloons(pixels, crop, height, width, { selection: true }), spot.box);
    if (balloon) Object.assign(spot, { balloon, box: balloon.body });
  }
  return {
    width, height, source, spots,
    demoBalloons,
    demo: true,
    name: "Дождь в Сеуле.psd",
    background: clean,
  };
}

function psdGradientEffect(value, [a, b, c, d]) {
  const { type, angle: direction, colorStops, opacityStops, ...settings } = normalizeGradient(value);
  const [x, y] = gradientDirection(direction);
  // Photoshop angles increase counterclockwise. Account for the text layer transform.
  const angle = -Math.atan2(a * y - c * x, d * x - b * y) * 180 / Math.PI;
  return {
    ...settings,
    type,
    angle,
    align: true,
    gradient: {
      type: "solid",
      name: "Градиент",
      colorStops: colorStops.map(stop => ({ ...stop, color: rgbFromHex(stop.color) })),
      opacityStops,
    },
  };
}

const psdEffectDefaults = { enabled: true, present: true, showInDialog: true, blendMode: "normal", opacity: 1 };
const psdPixels = value => ({ units: "Pixels", value });

function psdLayerStyles(styles) {
  const effects = {};
  for (const [name, effect] of styles) {
    const settings = {
      ...psdEffectDefaults,
      enabled: Boolean(effect.enabled),
      color: rgbFromHex(effect.color),
      opacity: effect.opacity / 100,
      size: psdPixels(effect.size),
      choke: psdPixels(0),
      antialiased: true,
    };
    if ("distance" in effect) {
      effects[name] = [{ ...settings, angle: effect.angle, distance: psdPixels(effect.distance), useGlobalLight: false,
        ...(name === "dropShadow" && { layerConceals: false }) }];
    } else effects[name] = { ...settings, technique: "softer", source: "edge", range: .5 };
  }
  return effects;
}

function psdTextAppearance(paint, strokeSize, matrix) {
  const effects = {};
  if (paint.fillGradient) {
    effects.gradientOverlay = [{ ...psdEffectDefaults, ...psdGradientEffect(paint.fillGradient, matrix) }];
  }
  if (strokeSize > 0) {
    const stroke = { ...psdEffectDefaults, position: "outside", size: psdPixels(strokeSize) };
    if (paint.strokeGradient) {
      const { gradient, opacity, type, ...settings } = psdGradientEffect(paint.strokeGradient, matrix);
      effects.stroke = [{ ...stroke, opacity, fillType: "gradient", gradient: { ...gradient, ...settings, style: type } }];
    } else {
      effects.stroke = [{ ...stroke, fillType: "color", color: rgbFromHex(paint.stroke) }];
    }
  }
  return effects;
}

function embedBlurredLettering(psdLib, children, rendered, blur, name, number, { imageResources, linkedFiles, sources }) {
  const { left, top, width, height } = rendered;
  const { canvas, source, blurs } = blur;
  const key = children.length === 1 ? source : children[1];
  let id = sources.get(key);
  if (!id) {
    id = crypto.randomUUID();
    const contents = children.map(layer => {
      const local = { ...layer, left: layer.left - left, top: layer.top - top };
      if (layer.text) {
        const transform = [...layer.text.transform];
        transform[4] -= left;
        transform[5] -= top;
        local.text = { ...layer.text, transform };
      }
      return local;
    });
    const data = new Uint8Array(psdLib.writePsd({ width, height, canvas: source, children: contents, imageResources },
      { psb: true, noBackground: true }));
    const suffix = children.length > 1 ? " · эффекты" : "";
    linkedFiles.push({ id, name: "Реплика " + numberLabel(number) + suffix + ".psb", type: "8BPB", creator: "8BIM", data });
    sources.set(key, id);
  }

  const defaults = {
    enabled: true, opacity: 1, blendMode: "normal", hasOptions: true,
    foregroundColor: { r: 0, g: 0, b: 0 }, backgroundColor: { r: 255, g: 255, b: 255 },
  };
  const list = [];
  if (blurs.gaussian) list.push({ ...defaults, type: "gaussian blur", name: "Gaussian Blur", filter: { radius: psdPixels(blurs.gaussian.radius) } });
  if (blurs.motion) list.push({ ...defaults, type: "motion blur", name: "Motion Blur", filter: {
    angle: blurs.motion.angle, distance: psdPixels(blurs.motion.distance),
  } });
  return {
    left, top, canvas, name,
    placedLayer: {
      id, type: "raster", width, height,
      transform: [left, top, left + width, top, left + width, top + height, left, top + height],
      resolution: { units: "Density", value: imageResources?.resolutionInfo.horizontalResolution ?? 72 },
      filter: { enabled: true, validAtPosition: true, maskEnabled: false, maskLinked: true, maskExtendWithWhite: true, list },
    },
  };
}

function psdPhraseLayer(psdLib, layer, spot, rendered, opacity, exportState) {
  const styles = letteringStyles(spot);
  if (!styles.length && !rendered) return { ...layer, opacity };
  const below = styles.filter(([, effect]) => effect.underLayer);
  const above = styles.filter(([, effect]) => !effect.underLayer);
  const underName = "Эффекты под слоем";
  const aboveName = "Эффекты поверх текста";
  const style = (name, entries) => ({
    name, left: layer.left, top: layer.top, canvas: layer.canvas, fillOpacity: 0, effects: psdLayerStyles(entries),
  });
  const raster = (name, canvas) => ({ name, left: rendered.left, top: rendered.top, canvas });

  const children = [];
  const settings = [];
  if (below.length) settings.push(style(underName, below));
  const under = rendered?.styleLayers.find(item => item.underLayer);
  if (under) children.push(raster(underName, under.canvas));
  let directBlur = null;
  for (const blur of rendered?.blurLayers ?? []) {
    if (blur.underLayer) {
      const name = (blur.blurs.gaussian ?? blur.blurs.motion).label;
      children.push(raster(name, blur.canvas));
      settings.push(embedBlurredLettering(psdLib, [layer], rendered, blur, name, spot.number, exportState));
    } else directBlur = blur;
  }
  if (directBlur) {
    const foreground = above.length ? [layer, style(aboveName, above)] : [layer];
    children.push(raster("Текст с размытием", directBlur.canvas));
    settings.push(embedBlurredLettering(psdLib, foreground, rendered, directBlur, layer.name, spot.number, exportState));
  } else {
    children.push(layer);
    const over = rendered?.styleLayers.find(item => !item.underLayer);
    if (over) children.push(raster(aboveName, over.canvas));
    if (above.length) settings.push(style(aboveName, above));
  }

  // Keep the rendered appearance visible and preserve editable Photoshop settings for reuse.
  if (settings.length) children.push({ name: "Редактируемые эффекты", hidden: true, opened: false, children: settings });
  return { name: layer.name, blendMode: "normal", opacity, opened: false, children };
}

export async function makePsd(page, translations, plan = null) {
  const psdLib = await getPsd();
  const layerData = page.layerData ?? (page.file && photoshopFormat(page.format) ? await readPSD(page.file, null, true) : null);
  const working = { ...page, layerData };
  const layers = sourceLayersForExport(working, psdLib);
  const composite = canvasOf(page.width, page.height);
  let artwork = null;
  try {
    if (layers.length) {
      artwork = page.layerArtwork;
      if (!artwork && hasLayerChanges(working)) {
        ({ layerArtwork: artwork } = await renderPsdLayers(working, working.layerVisibility));
      }
      artwork ??= page.source ?? await loadPSDSource(page.file);
    }
    const layouts = renderPage(composite, working, translations, "translation", artwork, plan);
    return writeLetteredPsd(psdLib, working, translations, composite, layouts, layers);
  } finally {
    releaseCanvas(composite);
    if (artwork !== page.source && artwork !== page.layerArtwork) releaseCanvas(artwork);
  }
}

function writeLetteredPsd(psdLib, page, translations, composite, plan, layers) {
  const imageResources = page.resolution ? { resolutionInfo: page.resolution } : undefined;
  const linkedFiles = [...(page.layerData?.linkedFiles ?? [])];
  for (const spot of page.spots) {
    const text = translationFor(translations, spot);
    const layout = plan.get(spot.id);
    if (!text || !layout) continue;
    const matrix = letteringMatrix(spot, layout);
    const [a, b, c, d, e, f] = matrix;
    const rasterBounds = () => letteringRasterBounds(composite.getContext("2d"), spot, layout, matrix);
    const rendered = spot.effects
      ? renderEffectLettering(page, rasterBounds, spot, layout,
        (surface, options) => drawLettering(surface, spot, layout, options), { keepBlurLayers: true })
      : null;
    const box = rendered ? rect(rendered.left, rendered.top, rendered.width, rendered.height)
      : limitRect(unionRects([frameBounds(mappedFrame(layout.box, matrix)), rasterBounds()]), page.width, page.height);
    const left = Math.floor(box.x);
    const top = Math.floor(box.y);
    const layerCanvas = canvasOf(box.x + box.width - left, box.y + box.height - top);
    const context = layerCanvas.getContext("2d");
    context.translate(-left, -top);
    const paint = letteringPaint(spot, layout.fillColors);
    drawLettering(context, spot, layout, { includeStroke: false, applyOpacity: false });
    const strokeSize = layout.outline * Math.sqrt(Math.abs(a * d - b * c));
    const effects = psdTextAppearance(paint, strokeSize, matrix);
    const layer = {
      left,
      top,
      canvas: layerCanvas,
      name: numberLabel(spot.number) + " · " + text.replace(/\s+/gu, " ").slice(0, 55),
      ...(paint.fillGradient && gradientHasTransparency(paint.fillGradient) && { fillOpacity: 0 }),
      ...(Object.keys(effects).length && { effects }),
      text: {
        text: layout.lines.join("\n"),
        transform: [
          a * layout.scale.x, b * layout.scale.x, c * layout.scale.y, d * layout.scale.y,
          a * layout.x + c * layout.firstY + e, b * layout.x + d * layout.firstY + f,
        ],
        shapeType: "point",
        antiAlias: "smooth",
        useFractionalGlyphWidths: true,
        style: {
          font: { name: layout.face.psd },
          fontSize: layout.points,
          horizontalScale: layout.horizontalScale,
          verticalScale: layout.vertical,
          autoKerning: layout.character.kerning !== "none",
          kerning: 0,
          tracking: layout.character.tracking,
          baselineShift: layout.shift,
          fontCaps: layout.character.caps === "small-caps" ? 1 : layout.character.caps === "upper" ? 2 : 0,
          fauxBold: layout.face.fauxBold || (layout.character.bold && layout.face.weight < 700),
          fauxItalic: layout.character.italic && layout.face.style !== "italic",
          underline: layout.character.underline,
          strikethrough: layout.character.strike,
          fillColor: rgbFromHex(paint.fill),
          leading: layout.leading / layout.scale.y,
          autoLeading: false,
        },
        paragraphStyle: { justification: spot.align },
      },
    };
    try {
      layers.push(psdPhraseLayer(psdLib, layer, spot, rendered, layout.character.opacity / 100,
        { imageResources, linkedFiles, sources: new Map() }));
    } finally {
      for (const source of new Set(rendered?.blurLayers.map(blur => blur.source))) releaseCanvas(source);
    }
  }
  return psdLib.writePsd({ width: page.width, height: page.height, canvas: composite, children: layers, imageResources,
    linkedFiles: linkedFiles.length ? linkedFiles : undefined }, { psb: page.format === "psb", noBackground: true,
    invalidateTextLayers: Boolean(page.layerTextEdits?.size) });
}
