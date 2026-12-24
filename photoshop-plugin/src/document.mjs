import { app, action, constants, core, imaging } from "photoshop";
import { storage, xmp } from "uxp";
import fflate from "../../dist/assets/vendor/fflate.js";
import { MAX_PHRASE_NUMBER, clamp, numberLabel, overlapRatio, readingOrder } from "../../dist/model.mjs";
import { bubbleSizeRange } from "./font-size.mjs";
import { allCaps, applyWordWeights, flushText, horizontal, newTextLayer, readText, selectionBounds, snapshot, vertical } from "./compat-document.mjs";
import { weightFaces } from "./templates.mjs";
import { isInnerStroke } from "../../dist/ocr-fragments.mjs";
import { SimpleXmp } from "./compat-xmp.mjs";

const metadataNamespace = "https://ilin.imperium.ai/photoshop/ocr/1.0/";
const metadataProperty = "numbering";
const numberGroupName = "AI · Номера";
const translationGroupName = "AI · тайп";
const previousTranslationGroupNames = ["ИИ тайп", "ILIN · Перевод"];
const metadataReference = { _property: "XMPMetadataAsUTF8" };
const fs = storage.localFileSystem;
const binary = storage.formats.binary;

export function requireDocument(expected = null) {
  const doc = app.documents.length ? app.activeDocument : null;
  if (!doc) throw new Error("Откройте страницу в Photoshop.");
  if (expected && (doc.id !== expected.id || doc.width !== expected.width || doc.height !== expected.height)) {
    throw new Error("Активная страница изменилась. Повторите действие в нужном документе.");
  }
  return doc;
}

function groupIn(layers, id) {
  if (id == null) return null;
  for (const layer of layers) {
    if (layer.kind !== constants.LayerKind.GROUP) continue;
    if (layer.id === id) return layer;
    const nested = groupIn(layer.layers, id);
    if (nested) return nested;
  }
  return null;
}

function namedTranslationGroup(doc) {
  return Array.from(doc.layers).find(layer => layer.kind === constants.LayerKind.GROUP && layer.name === translationGroupName);
}

function isBox(box) {
  return box && [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0;
}

async function guidesFor(doc) {
  const Meta = xmp?.XMPMeta ?? SimpleXmp;
  Meta.registerNamespace?.(metadataNamespace, "ilinocr");
  const target = [metadataReference, { _ref: "document", _id: doc.id }];
  const [result] = await action.batchPlay([{ _obj: "get", _target: target }], {});
  if (!result || result._obj === "error") throw new Error("Не удалось прочитать данные нумерации документа.");
  const packet = result.XMPMetadataAsUTF8 ? new Meta(result.XMPMetadataAsUTF8) : new Meta();
  const property = packet.getProperty(metadataNamespace, metadataProperty);
  let data;
  if (property?.value) {
    try { data = JSON.parse(String(property.value)); } catch { /* The document has no readable ILIN metadata. */ }
  }
  const labels = groupIn(doc.layers, data?.labelGroupId);
  const translation = groupIn(doc.layers, data?.translationGroupId) ?? namedTranslationGroup(doc)
    ?? Array.from(doc.layers).find(layer => layer.kind === constants.LayerKind.GROUP
      && previousTranslationGroupNames.includes(layer.name));
  const labelIds = new Set(labels ? Array.from(labels.layers, layer => layer.id) : []);
  const guides = data?.width === doc.width && data?.height === doc.height && Array.isArray(data?.guides)
    ? data.guides.filter(guide => Number.isSafeInteger(guide.number) && guide.number > 0 && guide.number <= MAX_PHRASE_NUMBER
      && labelIds.has(guide.labelId) && isBox(guide.box)) : [];
  return { packet, data, labels, translation, guides };
}

async function saveGuides(doc, packet, data) {
  packet.setProperty(metadataNamespace, metadataProperty, JSON.stringify(data));
  const [result] = await action.batchPlay([{
    _obj: "set",
    _target: [metadataReference, { _ref: "document", _id: doc.id }],
    to: { _obj: "XMPMetadataAsUTF8", XMPMetadataAsUTF8: packet.serialize() },
    _options: { dialogOptions: "dontDisplay" },
  }], {});
  if (!result || result._obj === "error") throw new Error("Photoshop не сохранил данные нумерации.");
}

async function editDocument(doc, name, mutate, commit = true) {
  return core.executeAsModal(async context => {
    requireDocument(doc);
    const suspension = await context.hostControl.suspendHistory({ documentID: doc.id, name });
    let done = false;
    try {
      const result = await mutate(context);
      done = !context.isCancelled;
      if (!done) throw new Error("Действие отменено.");
      return result;
    } finally {
      await context.hostControl.resumeHistory(suspension, done && commit);
    }
  }, { commandName: name });
}

async function editableOriginals(layers, skipped, output = []) {
  for (const layer of layers) {
    if (skipped.has(layer.id) || !layer.visible || layer.opacity === 0) continue;
    if (layer.kind === constants.LayerKind.GROUP) await editableOriginals(layer.layers, skipped, output);
    if (layer.kind !== constants.LayerKind.TEXT) continue;
    const text = await readText(layer);
    const original = text.contents.replace(/\r\n?/gu, "\n").trim();
    const { left, top, right, bottom } = layer.boundsNoEffects;
    if (!original || right <= left || bottom <= top) continue;
    const fontSize = text.characterStyle.size;
    output.push({ original, ink: { x: left, y: top, width: right - left, height: bottom - top },
      source: "layer", layerKey: String(layer.id), firstWordSize: fontSize > 0 ? { fontSize } : null });
  }
  return output;
}

function tilesFor(doc) {
  const tiles = [];
  const coreWidth = 1500, coreHeight = 1800, overlap = 240;
  for (let y = 0; y < doc.height; y += coreHeight) {
    for (let x = 0; x < doc.width; x += coreWidth) {
      const core = { x, y, right: Math.min(doc.width, x + coreWidth), bottom: Math.min(doc.height, y + coreHeight) };
      const left = Math.max(0, x - overlap), top = Math.max(0, y - overlap);
      tiles.push({ left, top, width: Math.min(doc.width, core.right + overlap) - left,
        height: Math.min(doc.height, core.bottom + overlap) - top, core });
    }
  }
  return tiles;
}

function layerInTile(layer, tile) {
  const { ink } = layer;
  const x = Math.max(0, ink.x - tile.left), y = Math.max(0, ink.y - tile.top);
  const right = Math.min(tile.width, ink.x + ink.width - tile.left);
  const bottom = Math.min(tile.height, ink.y + ink.height - tile.top);
  if (right <= x || bottom <= y) return [];
  return [{ ...layer, ink: { x, y, width: right - x, height: bottom - y } }];
}

const tileBufferLimit = 8 * 1024 * 1024;
const emptyRaster = { x: 0, y: 0, width: 0, height: 0, components: 4 };

async function captureTile(doc, tile) {
  if (typeof imaging?.getPixels !== "function") return snapshot(doc, tile);
  const { left, top, width, height } = tile;
  const { imageData, sourceBounds } = await imaging.getPixels({
    documentID: doc.id, sourceBounds: { left, top, width, height },
    colorSpace: "RGB", colorProfile: "sRGB IEC61966-2.1", componentSize: 8,
  });
  if (!imageData) return { raster: emptyRaster };
  try {
    const { width, height, components } = imageData;
    const raster = { x: sourceBounds.left - left, y: sourceBounds.top - top, width, height, components };
    if (!width || !height) return { raster };
    if (components !== 3 && components !== 4) throw new Error("Photoshop не вернул RGB-изображение для OCR.");
    const bytes = fflate.deflateSync(await imageData.getData({ chunky: true }), { level: 1 });
    return { bytes, raster };
  } finally {
    imageData.dispose();
  }
}

function placeSpot(spot, tile) {
  const offset = box => ({ ...box, x: box.x + tile.left, y: box.y + tile.top });
  const ink = offset(spot.ink);
  const x = ink.x + ink.width / 2, y = ink.y + ink.height / 2;
  const core = tile.core;
  const primary = x >= core.x && x < core.right && y >= core.y && y < core.bottom;
  const complete = ink.x > tile.left + 4 && ink.y > tile.top + 4
    && ink.x + ink.width < tile.left + tile.width - 4
    && ink.y + ink.height < tile.top + tile.height - 4;
  return { ...spot, ink, box: offset(spot.box), hangulRows: spot.hangulRows?.map(offset), primary, complete };
}

function mergeSpots(spots) {
  // A neighboring tile may have seen just the hollow parts of a glyph.
  const rows = spots.filter(s => s.primary || s.complete)
    .flatMap(s => s.tightWord ? [s.ink] : s.hangulRows ?? []);
  if (rows.length) spots = spots.filter(s => s.tightWord || !rows.some(row => isInnerStroke(s, row)));
  // A second overlapping tile may see only the edge of a complete bubble.
  // Prefer the full paragraph over a high-confidence fragment of that text.
  const whole = spots.filter(s => s.roundBody && s.complete);
  const compact = s => s.original.replace(/\s+/gu, "");
  if (whole.length) spots = spots.filter(s => s.roundBody || !whole.some(other =>
    overlapRatio(s.ink, other.ink) > .82 && compact(other).includes(compact(s))));
  const distinct = [];
  for (const spot of spots.filter(spot => spot.primary)) {
    const duplicate = distinct.findIndex(prior => overlapRatio(prior.ink, spot.ink) > .7
      && (prior.original === spot.original || overlapRatio(prior.box, spot.box) > .9));
    if (duplicate < 0) distinct.push(spot);
    else if ((spot.confidence ?? 100) > (distinct[duplicate].confidence ?? 100)) distinct[duplicate] = spot;
  }
  const overlap = spots.filter(spot => !spot.primary && spot.complete)
    .sort((a, b) => (b.confidence ?? 100) - (a.confidence ?? 100));
  for (const spot of overlap) {
    if (!distinct.some(prior => overlapRatio(prior.ink, spot.ink) > .55)) distinct.push(spot);
  }
  return readingOrder(distinct).map(({ primary, complete, roundBody, tightWord, hangulRows, ...spot }) => spot);
}

export async function selectionArea(doc) {
  const bounds = await selectionBounds(doc);
  if (!bounds) throw new Error("Выделите одну реплику инструментом «Прямоугольная область» (M) и нажмите «Точный скан».");
  const x = Math.max(0, Math.floor(bounds.left)), y = Math.max(0, Math.floor(bounds.top));
  const width = Math.min(doc.width, Math.ceil(bounds.right)) - x;
  const height = Math.min(doc.height, Math.ceil(bounds.bottom)) - y;
  if (width < 8 || height < 8) throw new Error("Выделение слишком маленькое. Обведите фразу целиком.");
  if (width * height > 5_500_000 || Math.max(width, height) > 8192) {
    throw new Error("Выделение слишком большое. Выделите только одну реплику.");
  }
  return { x, y, width, height };
}

export async function scanDocument(doc, bridge, language, signal, report, area = null) {
  let folder;
  let buffered = 0;
  const tiles = area ? [{
    left: area.x, top: area.y, width: area.width, height: area.height,
    core: { x: area.x, y: area.y, right: area.x + area.width, bottom: area.y + area.height },
  }] : tilesFor(doc);
  let started = false;
  try {
    const captured = await editDocument(doc, "Получение изображения для OCR", async context => {
      const { labels, translation } = await guidesFor(doc);
      const excluded = [labels, translation, namedTranslationGroup(doc)].filter(Boolean);
      const originals = await editableOriginals(doc.layers, new Set(excluded.map(layer => layer.id)));
      for (const layer of excluded) if (layer.visible) layer.visible = false;
      const captured = [];
      for (const [index, tile] of tiles.entries()) {
        signal.throwIfAborted();
        if (context.isCancelled) throw new Error("Сканирование отменено.");
        report("Получаем изображение · " + (index + 1) + " из " + tiles.length);
        context.reportProgress({ value: index / tiles.length });
        const layers = originals.flatMap(layer => layerInTile(layer, tile).filter(({ ink }) => !area ||
          ink.width * ink.height >= layer.ink.width * layer.ink.height * .8));
        // Precise mode can read an editable text layer without rendering any pixels.
        const image = area && layers.length ? { raster: emptyRaster } : await captureTile(doc, tile);
        if (image.bytes) {
          // Snapshot inside Photoshop's short modal operation, then run OCR outside it.
          // Only spill excess tiles on large pages. A single tile goes straight to OCR.
          const { bytes } = image;
          if (tiles.length > 1 && buffered + bytes.byteLength > tileBufferLimit) {
            if (!folder) {
              const temp = await fs.getTemporaryFolder();
              folder = await temp.createFolder("ilin-scan-" + Date.now() + "-" + Math.random().toString(36).slice(2));
            }
            image.file = await folder.createFile("tile-" + index + ".bin");
            const buffer = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
            await image.file.write(buffer, { format: binary });
            image.bytes = undefined;
          } else {
            buffered += bytes.byteLength;
          }
        }
        captured.push({ tile, ...image, layers, precise: Boolean(area) });
      }
      return captured;
    }, false);

    await bridge.request("start-scan", { language }, undefined, { signal });
    started = true;
    const spots = [];
    let ocrError = false;
    for (const [index, image] of captured.entries()) {
      signal.throwIfAborted();
      const { file, bytes: inMemory, ...data } = image;
      image.bytes = undefined;
      const prefix = captured.length > 1 ? "Область " + (index + 1) + " из " + captured.length + " · " : "";
      report(prefix + "Распознаём текст…");
      if (!file && !inMemory && !data.layers.length) continue;
      const bytes = file ? new Uint8Array(await file.read({ format: binary })) : inMemory;
      const result = await bridge.request("read-tile", data, bytes, {
        signal, report: (message, progress) => report(prefix + message + (Number.isFinite(progress) ? " · " + Math.round(progress) + "%" : "")),
      });
      spots.push(...result.spots.map(spot => placeSpot(spot, data.tile)));
      ocrError ||= result.ocrError;
    }
    return { spots: mergeSpots(spots), ocrError };
  } finally {
    if (started) await bridge.request("end-scan").catch(console.warn);
    if (folder) {
      try {
        for (const file of await folder.getEntries()) await file.delete();
        await folder.delete();
      } catch (error) {
        console.warn("Не удалось удалить временный снимок OCR.", error);
      }
    }
  }
}

export function letteringFont() {
  const fonts = Array.from(app.fonts);
  const font = fonts.find(face => face.postScriptName === "ArialMT")
    ?? fonts.find(face => face.postScriptName === "MyriadPro-Regular");
  return { name: font?.postScriptName ?? "MyriadPro-Regular", family: font?.family ?? "Arial" };
}

function interruption(context) {
  if (context.isCancelled) throw new Error("Действие отменено.");
}

async function createGroup(doc, name) {
  const group = await doc.createLayerGroup({ name });
  if (group.parent) await group.move(doc.layers[0], constants.ElementPlacement.PLACEBEFORE);
  return group;
}

async function moveInto(layer, group) {
  if (layer.parent?.id !== group.id) await layer.move(group, constants.ElementPlacement.PLACEINSIDE);
}

export function numberSpots(spots, first) {
  if (first + spots.length - 1 > MAX_PHRASE_NUMBER) throw new Error("Последний номер превысит 99999.");
  return spots.map((spot, index) => ({ ...spot, number: first + index }));
}

function translationIdsForNumbering(existing, next, ids) {
  if (!ids) return ids;
  // Dragging changes the numbers, not the bubbles or their styled text layers.
  const byLabel = new Map(existing.map(guide => [guide.labelId, guide]));
  const linked = next.some(guide => byLabel.has(guide.labelId));
  if (!linked && (existing.length !== next.length || !existing.every((guide, index) =>
    guide.original === next[index].original && overlapRatio(guide.box, next[index].box) > .9))) return ids;
  const moved = { ...ids };
  for (const guide of existing) delete moved[guide.number];
  for (const [index, guide] of next.entries()) {
    const before = linked ? byLabel.get(guide.labelId) : existing[index];
    if (before && ids[before.number] != null) moved[guide.number] = ids[before.number];
    else delete moved[guide.number];
  }
  return moved;
}

async function writeNumbers(doc, state, numbered, context, progressEnd = 1) {
  const { data, labels, translation, guides } = state;
  const group = labels ?? await createGroup(doc, numberGroupName);
  if (group.name !== numberGroupName) group.name = numberGroupName;
  const previous = new Set(Array.isArray(data?.guides) ? data.guides.map(guide => guide.labelId) : []);
  const retained = new Set(numbered.map(guide => guide.labelId));
  const markers = new Map();
  for (const layer of Array.from(group.layers)) {
    if (!previous.has(layer.id)) continue;
    if (retained.has(layer.id) && layer.kind === constants.LayerKind.TEXT) markers.set(layer.id, layer);
    else await layer.delete();
  }

  let font, textColor;
  const width = doc.width;
  const fontSize = Math.max(14, Math.min(38, width * .022));

  const next = [];
  for (const [index, spot] of numbered.entries()) {
    interruption(context);
    const { box, number } = spot;
    const label = numberLabel(number);
    let layer = markers.get(spot.labelId);
    if (layer) {
      const text = await readText(layer);
      if (text.contents !== label) {
        text.contents = label;
        await flushText(text);
        layer.name = label;
      }
    } else {
      if (!font) {
        font = letteringFont();
        textColor = colorObject();
        textColor.rgb.red = 207;
        textColor.rgb.green = 47;
        textColor.rgb.blue = 141;
      }
      const x = Math.min(Math.max(1, box.x), Math.max(1, width - fontSize * String(number).length));
      const y = Math.max(fontSize, box.y - 3);
      layer = await newTextLayer(doc, {
        name: label, contents: label, fontName: font.name, fontSize, position: { x, y }, textColor,
      });
      await moveInto(layer, group);
    }
    next.push({ ...spot, labelId: layer.id });
    context.reportProgress({ value: (index + 1) / numbered.length * progressEnd });
  }
  group.visible = true;
  return { ...data, width, height: doc.height, labelGroupId: group.id,
    translationGroupId: translation?.id, translationIds: translationIdsForNumbering(guides, next, data?.translationIds), guides: next };
}

export async function addNumbers(doc, numbered, existing = null) {
  return editDocument(doc, "Нумерация баблов OCR-Bububbler", async context => {
    const state = await guidesFor(doc);
    if (existing && !sameNumbering(state.guides, existing)) {
      throw new Error("Нумерация изменилась. Повторите действие.");
    }
    // Reuse markers only when a full rescan found the same phrases in the same places.
    const unchanged = !existing && numbered.length === state.guides.length && numbered.every((spot, i) => {
      const before = state.guides[i];
      return spot.original === before.original && spot.box.x === before.box.x && spot.box.y === before.box.y
        && spot.box.width === before.box.width && spot.box.height === before.box.height;
    });
    const spots = unchanged ? numbered.map((spot, i) => ({ ...spot, labelId: state.guides[i].labelId })) : numbered;
    const data = await writeNumbers(doc, state, spots, context);
    const combined = existing && numbered.length < existing.length;
    if (((!existing && !unchanged) || combined) && data.translationIds) {
      // A fresh scan may combine previously numbered fragments. Reposition
      // affected translations on insertion, even if the wording is unchanged.
      const old = new Map(state.guides.map(guide => [guide.number, guide.box]));
      const active = new Set(data.guides.map(guide => data.translationIds[guide.number]));
      const pending = new Set(data.relocate ?? []);
      for (const guide of data.guides) {
        const before = old.get(guide.number);
        const id = data.translationIds[guide.number];
        if (id != null && (!before || ["x","y","width","height"].some(k => before[k] !== guide.box[k]))) pending.add(id);
      }
      data.relocate = [...pending];
      const unused = new Set([...(data.unused ?? []), ...Object.values(state.data.translationIds)]);
      data.unused = [...unused].filter(id => !active.has(id));
    }
    if ((existing || unchanged && !sameNumbering(state.guides, data.guides)) && state.translation && data.translationIds) {
      await orderTranslationLayers(state.translation, data.translationIds, context);
    }
    await saveGuides(doc, state.packet, data);
    return data.guides;
  });
}

export async function numberedGuides(doc) {
  return (await guidesFor(doc)).guides;
}

export async function documentPreview(doc) {
  const state = await guidesFor(doc);
  return { guides: state.guides, layerTypes: state.data?.layerTypes ?? {} };
}

export async function insertionGuides(doc, fonts, style) {
  const { guides, translation, data } = await guidesFor(doc);
  const byId = new Map(Array.from(translation?.layers ?? [], layer => [layer.id, layer]));
  const layouts = new Map();
  const scale = 72 / (doc.resolution || 72);
  // Reflow changed translations with their actual Photoshop settings, including edits made by hand.
  for (const guide of guides) {
    const layer = byId.get(data.translationIds?.[guide.number]);
    if (layer?.kind !== constants.LayerKind.TEXT) continue;
    const text = (await readText(layer)).characterStyle;
    const record = data.layerTypes?.[layer.id];
    // Older documents have no auto-size marker. Only migrate the matching
    // automatic template, type and face. Later manual size changes take priority.
    const followOriginal = style.character.size == null && record?.template === style.template
      && record.type === style.type && (text.font === style.font.name || text.font === record.wordFace)
      && (record.autoSizePx === undefined || (record.autoSizePx != null && Math.abs(record.autoSizePx - text.size) < .01));
    // Keep the actual size as a reference even if this face is no longer installed.
    const font = fonts.get(text.font) ?? { name: text.font, family: text.font || "Arial", style: "" };
    layouts.set(guide.labelId, {
      font, followOriginal, character: {
        size: text.size * scale, width: text.horizontalScale, height: text.verticalScale,
        leading: text.useAutoLeading ? null : text.leading * scale,
        bold: text.fauxBold, italic: text.fauxItalic, tracking: text.tracking,
        upper: text.capitalization === allCaps(),
      },
    });
  }
  return { guides, layouts };
}

export function sameNumbering(a, b) {
  return a.length === b.length && a.every((guide, index) =>
    guide.labelId === b[index].labelId && guide.number === b[index].number);
}

async function centerText(layer, box, constrain, minimum = 1) {
  let bounds = layer.boundsNoEffects;
  if (constrain) {
    const factor = Math.min(.94 * box.width / Math.max(1, bounds.right - bounds.left),
      .96 * box.height / Math.max(1, bounds.bottom - bounds.top));
    if (factor < 1) {
      const item = await readText(layer);
      const text = item.characterStyle;
      const size = Math.max(minimum, text.size * factor);
      if (size < text.size) {
        text.size = size;
        await flushText(item);
        bounds = layer.boundsNoEffects;
      }
    }
  }
  const x = box.x + box.width / 2 - (bounds.left + bounds.right) / 2;
  const y = box.y + box.height / 2 - (bounds.top + bounds.bottom) / 2;
  if (Math.abs(x) >= .25 || Math.abs(y) >= .25) await layer.translate(x, y);
  return bounds.right - bounds.left > box.width + .5 || bounds.bottom - bounds.top > box.height + .5;
}

function colorObject() {
  return typeof app.SolidColor === "function" ? new app.SolidColor() : { rgb: {} };
}

async function applyCharacter(item, style, resolution, insertionSize = null, keepColor = false) {
  const text = item.characterStyle;
  const { character, font } = style;
  const pixelsPerPoint = resolution / 72;
  text.font = font.name;
  if (insertionSize != null) text.size = insertionSize;
  else if (character.size != null) text.size = character.size * pixelsPerPoint;
  text.horizontalScale = character.width;
  text.verticalScale = character.height;
  text.tracking = character.tracking;
  text.useAutoLeading = character.leading == null;
  if (character.leading != null) text.leading = character.leading * pixelsPerPoint;
  text.fauxBold = character.bold;
  text.fauxItalic = character.italic;
  text.capitalization = character.upper ? allCaps() : (constants.TextCase?.NORMAL ?? "normal");
  if (!keepColor) {
    const color = colorObject();
    color.rgb.red = parseInt(character.color.slice(1, 3), 16);
    color.rgb.green = parseInt(character.color.slice(3, 5), 16);
    color.rgb.blue = parseInt(character.color.slice(5, 7), 16);
    text.color = color;
  }
  await flushText(item, true);
}

function assignedType({ template, type, label }, autoSizePx = null) {
  // Use the layer ID as the key in XMP. A bubble can be renumbered without changing its layer.
  return { template, type, label, autoSizePx };
}

export function selectedTextLayers(doc) {
  if (!doc) return [];
  return Array.from(doc.activeLayers ?? []).filter(layer => {
    if (layer.kind !== constants.LayerKind.TEXT || layer.locked) return false;
    for (let parent = layer.parent; parent; parent = parent.parent) {
      if (parent.allLocked || parent.name === numberGroupName || parent.name === "ILIN · Номера") return false;
    }
    return true;
  });
}

async function selectLayers(layers) {
  const commands = layers.map((layer, index) => ({
    _obj: "select", _target: [{ _ref: "layer", _id: layer.id }], makeVisible: false,
    ...(index && { selectionModifier: { _enum: "selectionModifierType", _value: "addToSelection" } }),
    _options: { dialogOptions: "dontDisplay" },
  }));
  const result = await action.batchPlay(commands, {});
  if (result.some(item => item._obj === "error")) throw new Error("Не удалось выделить слои в Photoshop.");
}

export async function assignType(doc, style, { keepColor = false } = {}) {
  const selected = Array.from(doc.activeLayers);
  const targets = selectedTextLayers(doc);
  if (!targets.length) throw new Error("Выделите текстовые слои в Photoshop.");
  return editDocument(doc, "Тип реплики · " + style.label, async context => {
    const current = new Set(Array.from(doc.activeLayers, layer => layer.id));
    if (current.size !== selected.length || selected.some(layer => !current.has(layer.id))) {
      throw new Error("Выделение изменилось. Повторите назначение типа.");
    }
    const { packet, data, labels } = await guidesFor(doc);
    const layers = targets.filter(layer => !labels || layer.parent?.id !== labels.id);
    if (!layers.length) throw new Error("Выделите слои с репликами.");
    const layerTypes = { ...data?.layerTypes };
    const multiple = selected.length > 1;
    try {
      for (const [index, layer] of layers.entries()) {
        interruption(context);
        // Isolate each layer so that a move cannot translate the entire selection.
        if (multiple) await selectLayers([layer]);
        const { left, top, right, bottom } = layer.boundsNoEffects;
        await applyCharacter(await readText(layer), style, doc.resolution || 72, null,
          keepColor || style.character.color === "#000000");
        await centerText(layer, { x: left, y: top, width: right - left, height: bottom - top }, false);
        layerTypes[layer.id] = assignedType(style);
        context.reportProgress({ value: (index + 1) / layers.length });
      }
    } finally {
      if (multiple) await selectLayers(selected);
    }
    await saveGuides(doc, packet, { ...data, layerTypes });
    return { count: layers.length, layerTypes };
  });
}

async function orderTranslationLayers(group, translationIds, context) {
  const numbers = new Map(Object.entries(translationIds).map(([number, id]) => [id, Number(number)]));
  const stack = Array.from(group.layers);
  const slots = [];
  for (const [index, layer] of stack.entries()) {
    if (!numbers.has(layer.id) || layer.kind !== constants.LayerKind.TEXT) continue;
    slots.push(index);
    // A renumbered layer can be missing from a partial translation file.
    const name = layer.name;
    const prefix = numberLabel(numbers.get(layer.id)) + " · ";
    if (/^\d+ · /u.test(name) && !name.startsWith(prefix)) layer.name = name.replace(/^\d+ · /u, prefix);
  }

  const ordered = slots.map(index => stack[index]).sort((a, b) => numbers.get(a.id) - numbers.get(b.id));
  // A single drag rotates a contiguous range. One Photoshop move is enough
  // unless unrelated artwork occupies a slot inside that range.
  const first = slots.findIndex((slot, i) => stack[slot] !== ordered[i]);
  if (first < 0) return;
  let last = slots.length - 1;
  while (stack[slots[last]] === ordered[last]) last -= 1;
  if (slots[last] - slots[first] === last - first) {
    interruption(context);
    if (ordered[first] === stack[slots[last]]
      && ordered.slice(first + 1, last + 1).every((layer, i) => layer === stack[slots[first] + i])) {
      await ordered[first].move(stack[slots[first]], constants.ElementPlacement.PLACEBEFORE);
      return;
    }
    if (ordered[last] === stack[slots[first]]
      && ordered.slice(first, last).every((layer, i) => layer === stack[slots[first] + i + 1])) {
      await ordered[last].move(stack[slots[last]], constants.ElementPlacement.PLACEAFTER);
      return;
    }
  }
  for (const [rank, slot] of slots.entries()) {
    const desired = ordered[rank];
    const displaced = stack[slot];
    if (desired === displaced) continue;
    interruption(context);
    // Swap only the two phrase layers so artwork between them retains its position.
    const from = stack.indexOf(desired, slot + 1);
    await desired.move(displaced, constants.ElementPlacement.PLACEBEFORE);
    if (from > slot + 1) await displaced.move(stack[from - 1], constants.ElementPlacement.PLACEAFTER);
    stack[slot] = desired;
    stack[from] = displaced;
  }
}

export async function placeTranslation(doc, lettering, style, { existing, pending, guides }, layout, fonts) {
  return editDocument(doc, "Вставка перевода OCR-Bububbler", async context => {
    const state = await guidesFor(doc);
    if (!sameNumbering(state.guides, existing)) throw new Error("Нумерация изменилась. Повторите вставку текста.");
    if (state.labels && state.labels.name !== numberGroupName) state.labels.name = numberGroupName;
    const start = pending ? .5 : 0;
    const data = pending ? await writeNumbers(doc, state, pending, context, start) : state.data;
    const { translation } = state;
    const group = namedTranslationGroup(doc) ?? translation ?? await createGroup(doc, translationGroupName);
    if (group.name !== translationGroupName) group.name = translationGroupName;

    const translationIds = { ...data.translationIds };
    const layerTypes = { ...data.layerTypes };
    let created = 0;
    const layers = new Map(Array.from(group.layers, layer => [layer.id, layer]));
    if (translation && translation.id !== group.id) {
      const owned = new Set(Object.values(translationIds));
      for (const layer of Array.from(translation.layers)) {
        if (owned.has(layer.id) && layer.kind === constants.LayerKind.TEXT) {
          await moveInto(layer, group);
          layers.set(layer.id, layer);
        }
      }
      if (!translation.layers.length && previousTranslationGroupNames.includes(translation.name)) await translation.delete();
    }

    const resolution = doc.resolution || 72;
    const overflow = [];
    const relocate = new Set(data.relocate ?? []);
    const hidden = new Set(data.hiddenByRescan ?? []);
    const live = new Set(data.guides.map(guide => translationIds[guide.number]));
    const byNumber = new Map(guides.map(guide => [guide.number, guide]));
    const variants = new Map();
    function wordFaces(item) {
      if (!item.weights?.length) return null;
      const font = byNumber.get(item.number)?.layoutStyle?.font ?? style.font;
      if (!variants.has(font.name)) variants.set(font.name, weightFaces(font, fonts));
      return variants.get(font.name);
    }
    for (const id of data.unused ?? []) {
      const layer = layers.get(id);
      if (!live.has(id) && layer?.kind === constants.LayerKind.TEXT && layer.visible && !layer.locked) {
        layer.visible = false;
        hidden.add(id);
      }
    }
    let completed = 0;
    async function place(item, range) {
      interruption(context);
      const label = numberLabel(item.number);
      const faces = wordFaces(item);
      const name = label + " · " + item.contents.replace(/\s+/gu, " ").slice(0, 54);
      let layer = layers.get(translationIds[item.number]);
      if (layer?.kind === constants.LayerKind.TEXT) {
        const text = await readText(layer);
        const converted = !text.isPointText;
        if (converted) await text.convertToPointText();
        const wasVertical = text.orientation === vertical();
        if (wasVertical) text.orientation = horizontal();
        if (hidden.delete(layer.id)) layer.visible = true;
        const current = text.characterStyle.size;
        const preferred = item.fromOriginal ? item.fontSize : current;
        const size = range ? clamp(preferred, range.min, range.max) : preferred;
        const changed = text.contents !== item.contents || converted;
        if (changed) {
          text.contents = item.contents;
        }
        if (size !== current) text.characterStyle.size = size;
        await flushText(text);
        if (faces) await applyWordWeights(layer, item.contents, item.weights, faces);
        if (changed) layer.name = name;
        const reposition = relocate.delete(layer.id);
        if (changed || faces || size !== current || wasVertical || reposition) {
          if (await centerText(layer, item.box, false)) overflow.push(item.number);
        }
        if (item.fromOriginal) layerTypes[layer.id] = { ...layerTypes[layer.id], autoSizePx: text.characterStyle.size };
      } else {
        const preferred = style.character.size == null ? item.fontSize : style.character.size * resolution / 72;
        const fontSize = range ? clamp(preferred, range.min, range.max) : preferred;
        layer = await newTextLayer(doc, {
          name, contents: item.contents, fontName: style.font.name, fontSize,
          position: { x: item.box.x + item.box.width / 2, y: item.box.y + item.box.height / 2 },
        });
        const text = await readText(layer);
        if (!text.isPointText) await text.convertToPointText();
        text.orientation = horizontal();
        text.paragraphStyle.justification = constants.Justification?.CENTER ?? "center";
        await applyCharacter(text, style, resolution, fontSize);
        if (faces) await applyWordWeights(layer, item.contents, item.weights, faces);
        await moveInto(layer, group);
        const fitBox = style.character.size == null && !item.fromOriginal;
        if (await centerText(layer, item.box, fitBox, range?.min)) overflow.push(item.number);
        translationIds[item.number] = layer.id;
        layerTypes[layer.id] = assignedType(style, style.character.size == null ? (await readText(layer)).characterStyle.size : null);
        created += 1;
      }
      if (faces && layerTypes[layer.id]) layerTypes[layer.id].wordFace = faces[Number(item.weights[0].bold)].font;
      context.reportProgress({ value: start + ++completed / lettering.length * (1 - start) });
      return layer;
    }

    // Fit the first translated bubble before making the others. A partial import
    // may leave an earlier translation in place, which remains the reference.
    const first = guides.find(guide => guide.number === lettering[0].number || guide.layoutStyle);
    const included = first.number === lettering[0].number;
    const anchor = included ? await place(lettering[0], null) : layers.get(translationIds[first.number]);
    const referenceSize = anchor ? (await readText(anchor)).characterStyle.size : null;
    if (!(referenceSize > 0)) throw new Error("Не удалось определить кегль первой реплики. Повторите вставку.");
    const range = bubbleSizeRange(referenceSize, resolution);
    const predicted = included ? lettering[0].fontSize : first.layoutStyle.character.size * resolution / 72;
    let remaining = lettering;
    // Photoshop may shrink the first layer after measuring its actual glyphs.
    // Rewrap under these final limits only when the reference has changed.
    if (lettering.length > Number(included) && Math.abs(referenceSize - predicted) > .001) {
      remaining = (await layout(referenceSize)).lettering;
    }
    // Photoshop normally adds each new layer above the previous one.
    for (let i = remaining.length - 1; i >= Number(included); i--) await place(remaining[i], range);
    await orderTranslationLayers(group, translationIds, context);
    group.visible = true;
    await saveGuides(doc, state.packet, { ...data, translationGroupId: group.id, translationIds, layerTypes,
      relocate: [...relocate], hiddenByRescan: [...hidden], unused: [] });
    return { created, layerTypes, overflow: overflow.sort((a, b) => a - b) };
  });
}
