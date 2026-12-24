import { action, app, constants } from "photoshop";
import { storage } from "uxp";

// Photoshop 24.0–24.1 has text layers in the Action Manager, before the
// TextItem DOM was introduced in 24.2. DOM distances are in 72-ppi pixels;
// Action Manager stores type sizes in actual points.
const units = (_unit, _value) => ({ _unit, _value });
const choice = (_enum, _value) => ({ _enum, _value });
const pixelsPerPoint = () => (app.activeDocument.resolution || 72) / 72;
const pt = px => units("pointsUnit", px / pixelsPerPoint());
const px = value => value?._value * (value?._unit === "pixelsUnit" ? 1 : pixelsPerPoint());
const normal = () => constants.TextCase?.NORMAL ?? "normal";
export const allCaps = () => constants.TextCase?.ALLCAPS ?? "allCaps";
export const horizontal = () => constants.Orientation?.HORIZONTAL ?? "horizontal";
export const vertical = () => constants.Orientation?.VERTICAL ?? "vertical";
const range = (text, key, value) => [{ _obj: key + "Range", from: 0, to: text.length, [key]: value }];
const rgb = color => ({ _obj: "RGBColor", red: color.rgb.red, grain: color.rgb.green, blue: color.rgb.blue });

async function perform(command) {
  const [result] = await action.batchPlay([{ ...command, _options: { dialogOptions: "dontDisplay" } }], {});
  if (!result || result._obj === "error") throw new Error(result?.message || "Photoshop не смог изменить текстовый слой.");
  return result;
}

export async function newTextLayer(doc, options) {
  if (typeof doc.createTextLayer === "function") return doc.createTextLayer(options);
  const { name, contents, fontName, fontSize, position, textColor } = options;
  const character = { _obj: "textStyle", fontPostScriptName: fontName, size: pt(fontSize),
    ...(textColor && { color: rgb(textColor) }) };
  const paragraph = { _obj: "paragraphStyle", align: choice("alignmentType", textColor ? "left" : "center"),
    hyphenate: false };
  const before = doc.activeLayers[0]?.id;
  await perform({
    _obj: "make", _target: [{ _ref: "textLayer" }],
    using: { _obj: "textLayer", textKey: contents, orientation: choice("orientation", "horizontal"),
      textClickPoint: { _obj: "paint", horizontal: units("percentUnit", position.x * 100 / doc.width),
        vertical: units("percentUnit", position.y * 100 / doc.height) },
      textStyleRange: range(contents, "textStyle", character),
      paragraphStyleRange: range(contents, "paragraphStyle", paragraph) },
  });
  const layer = doc.activeLayers[0];
  if (layer?.kind !== constants.LayerKind.TEXT || layer.id === before) throw new Error("Не удалось создать слой с репликой.");
  layer.name = name;
  return layer;
}

async function rawText(layer) {
  const raw = (await perform({
    _obj: "get", _target: [{ _property: "textKey" }, { _ref: "layer", _id: layer.id }],
  })).textKey;
  if (typeof raw?.textKey !== "string") throw new Error("Не удалось прочитать текст слоя «" + layer.name + "».");
  return raw;
}

export async function readText(layer) {
  const native = layer.textItem;
  if (native) return native;
  const raw = await rawText(layer);
  const style = raw.textStyleRange?.[0]?.textStyle ?? {};
  const point = raw.textShape?.[0]?.char?._value !== "box";
  const upright = raw.orientation?._value !== "vertical" && raw.textShape?.[0]?.orientation?._value !== "vertical";
  const size = px(style.size) || px(style.impliedFontSize) || 12 * pixelsPerPoint();
  return {
    legacy: { raw, layer, size, point, upright },
    contents: raw.textKey,
    isPointText: point,
    async convertToPointText() { this.isPointText = true; },
    orientation: upright ? horizontal() : vertical(),
    paragraphStyle: {},
    characterStyle: {
      size, font: style.fontPostScriptName, horizontalScale: style.horizontalScale ?? 100,
      verticalScale: style.verticalScale ?? 100, tracking: style.tracking ?? 0,
      fauxBold: !!style.syntheticBold, fauxItalic: !!style.syntheticItalic,
      useAutoLeading: style.autoLeading !== false, leading: px(style.leading) || size * 1.2,
      capitalization: style.fontCaps?._value === "allCaps" ? allCaps() : normal(),
    },
  };
}

function writableStyle(source, updates) {
  const style = { ...source, ...updates };
  for (const field of ["impliedFontSize", "impliedLeading", "impliedBaselineShift", "styleSheetHasParent"]) delete style[field];
  if (updates.fontPostScriptName) {
    delete style.fontName;
    delete style.fontStyleName;
    delete style.fontAvailable;
  }
  if (updates.autoLeading) delete style.leading;
  return style;
}

// TextItem exposes only global setters. Use Action Manager ranges for mixed
// weights, splitting existing ranges so manual colors and tracking survive.
export async function applyWordWeights(layer, contents, weights, faces) {
  if (!weights?.length) return;
  const native = layer.textItem;
  if (native && weights.length === 1) {
    const style = native.characterStyle, face = faces[Number(weights[0].bold)];
    if (style.font !== face.font) style.font = face.font;
    style.fauxBold = face.fauxBold;
    return;
  }
  const raw = await rawText(layer);
  if (raw.textKey !== contents || !raw.textStyleRange?.length) {
    throw new Error("Не удалось сопоставить начертание Word с текстом слоя «" + layer.name + "».");
  }
  const ranges = [];
  let index = 0;
  for (const source of raw.textStyleRange) {
    while (index + 1 < weights.length && weights[index].to <= source.from) index++;
    for (let i = index; i < weights.length && weights[i].from < source.to; i++) {
      const run = weights[i], face = faces[Number(run.bold)];
      const from = Math.max(run.from, source.from);
      // Photoshop can include its implicit final paragraph mark.
      const to = i === weights.length - 1 ? source.to : Math.min(run.to, source.to);
      if (from >= to) continue;
      ranges.push({ _obj: "textStyleRange", from, to, textStyle: writableStyle(source.textStyle,
        { fontPostScriptName: face.font, syntheticBold: face.fauxBold }) });
    }
  }
  await perform({ _obj: "set", _target: [{ _ref: "textLayer", _id: layer.id }],
    to: { _obj: "textLayer", textStyleRange: ranges } });
}

// Native TextItem setters take effect immediately. For older hosts commit
// only the changed fields, keeping Photoshop's other type attributes intact.
export async function flushText(item, applyStyle = false) {
  if (!item.legacy) return;
  const { raw, layer, size, point, upright } = item.legacy;
  const type = item.characterStyle, contents = item.contents;
  const replace = contents !== raw.textKey;
  const shape = (!point && item.isPointText) || (!upright && item.orientation === horizontal());
  if (!replace && !applyStyle && !shape && size === type.size) return;
  const to = { _obj: "textLayer" };
  if (replace) to.textKey = contents;
  if (shape) {
    to.orientation = choice("orientation", "horizontal");
    to.textShape = [{ _obj: "textShape", char: choice("char", "paint"), orientation: to.orientation }];
  }
  if (applyStyle || size !== type.size) {
    const style = { _obj: "textStyle", size: pt(type.size) };
    if (applyStyle) Object.assign(style, {
      fontPostScriptName: type.font, horizontalScale: type.horizontalScale, verticalScale: type.verticalScale,
      tracking: type.tracking, autoLeading: type.useAutoLeading, syntheticBold: type.fauxBold,
      syntheticItalic: type.fauxItalic, fontCaps: choice("fontCaps", type.capitalization === allCaps() ? "allCaps" : "normal"),
      ...(type.color && { color: rgb(type.color) }), ...(!type.useAutoLeading && { leading: pt(type.leading) }),
    });
    to.textStyleRange = !replace && raw.textStyleRange?.length
      ? raw.textStyleRange.map(run => ({ ...run, textStyle: writableStyle(run.textStyle, style) }))
      : range(contents, "textStyle", writableStyle(raw.textStyleRange?.[0]?.textStyle, style));
  }
  if (item.paragraphStyle.justification != null) {
    to.paragraphStyleRange = range(contents, "paragraphStyle",
      { _obj: "paragraphStyle", align: choice("alignmentType", "center"), hyphenate: false });
  }
  await perform({ _obj: "set", _target: [{ _ref: "textLayer", _id: layer.id }], to });
}

// The Selection DOM arrived after the Action Manager's selection property.
export async function selectionBounds(doc) {
  if (doc.selection !== undefined) return doc.selection?.bounds;
  try {
    const { selection } = await perform({ _obj: "get",
      _target: [{ _property: "selection" }, { _ref: "document", _id: doc.id }] });
    const bounds = {};
    for (const name of ["left", "top", "right", "bottom"]) {
      bounds[name] = selection?.[name]?._value ?? selection?.[name];
      if (!Number.isFinite(bounds[name])) return null;
    }
    return bounds;
  } catch { return null; }
}

// Use a merged duplicate for hosts with no Imaging API. Never crop, flatten,
// change the color mode of, or save the user's document.
export async function snapshot(doc, tile) {
  const { left, top, width, height } = tile;
  const tmp = await storage.localFileSystem.getTemporaryFolder();
  const file = await tmp.createFile("ilin-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".png");
  try {
    const copy = await doc.duplicate("OCR-Bububbler", true);
    if (!copy || copy.id === doc.id) throw new Error("Не удалось получить снимок для OCR.");
    try {
      if (left || top || width !== doc.width || height !== doc.height) {
        await copy.crop({ left, top, right: left + width, bottom: top + height });
      }
      if (copy.mode && constants.ChangeMode?.RGB && copy.mode !== constants.DocumentMode?.RGB) {
        await copy.changeMode(constants.ChangeMode.RGB);
      }
      if (copy.bitsPerChannel && constants.BitsPerChannelType?.EIGHT &&
          copy.bitsPerChannel !== constants.BitsPerChannelType.EIGHT) {
        copy.bitsPerChannel = constants.BitsPerChannelType.EIGHT;
      }
      await copy.saveAs.png(file, {}, true);
    } finally {
      await copy.closeWithoutSaving();
    }
    const bytes = new Uint8Array(await file.read({ format: storage.formats.binary }));
    if (bytes.length > 24000000) throw new Error("Изображение слишком большое. Уменьшите выделение.");
    return { bytes, raster: { x: 0, y: 0, width, height, components: 4, png: true } };
  } finally {
    await file.delete();
  }
}
