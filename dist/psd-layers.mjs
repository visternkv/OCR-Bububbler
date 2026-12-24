import { canvasOf, releaseCanvas } from "./assets.mjs";
import { limitRect, rect, unionRects } from "./model.mjs";
import { rasterPsdText } from "./psd-text.mjs";
import { yieldToBrowser } from "./workload.mjs";

export const MAX_PSD_PIXELS = 30_000_000;
export const pageSideLimit = format => format === "psb" ? 65_535 : 30_000;
const compositeKey = "composite";
const blendModes = {
  darken: "darken", multiply: "multiply", "color burn": "color-burn",
  lighten: "lighten", screen: "screen", "color dodge": "color-dodge", "linear dodge": "lighter",
  overlay: "overlay", "soft light": "soft-light", "hard light": "hard-light",
  difference: "difference", exclusion: "exclusion", hue: "hue", saturation: "saturation",
  color: "color", luminosity: "luminosity",
};
const opacityOf = layer => (layer.opacity ?? 1) * (layer.fillOpacity ?? 1);
export const layerKey = (parent, index) => parent ? parent + "/" + index : String(index);
export const layerVisible = (layer, key, visibility) => visibility?.get(key) ?? !layer.hidden;
export const hasLayerChanges = page => Boolean(page.layerVisibility?.size || page.layerTextEdits?.size || page.deletedLayers?.size);

function entries(children, parent = "") {
  return children.map((layer, index) => {
    const key = layerKey(parent, index);
    return {
      key,
      name: layer.name?.trim() || (layer.children ? "Группа" : "Слой"),
      hidden: Boolean(layer.hidden),
      kind: layer.children ? "group" : layer.text ? "text" : "image",
      ...(layer.text && { text: layer.text }),
      children: layer.children ? entries(layer.children, key) : [],
    };
  });
}

export function describePsdLayers(children) {
  return children?.length ? entries(children) : [
    { key: compositeKey, name: "Совмещённое изображение", hidden: false, kind: "image", children: [] },
  ];
}

export function hiddenLayerKeys(layers, visibility, deletedLayers) {
  const result = new Set();
  const visit = (items, parentVisible) => {
    for (const item of items) {
      const visible = parentVisible && !deletedLayers?.has(item.key) && layerVisible(item, item.key, visibility);
      if (!visible) result.add(item.key);
      visit(item.children, visible);
    }
  };
  visit(layers, true);
  return result;
}

function remainingLayers(layers, parent, deletedLayers) {
  let clippingBaseDeleted = false;
  return layers.flatMap((layer, index) => {
    const key = layerKey(parent, index);
    const deleted = Boolean(deletedLayers?.has(key));
    if (!layer.clipping) clippingBaseDeleted = deleted;
    if (deleted) return [];
    // Keep clipped siblings when their base layer is deleted, with no attachment to a different base.
    return [{ key, layer: clippingBaseDeleted ? { ...layer, clipping: false } : layer }];
  });
}

function maskForEditedLayer(psd, layer, mask, left, top, realMask) {
  if (!mask) return undefined;
  const shiftX = mask.positionRelativeToLayer ? (layer.left ?? 0) - left : 0;
  const shiftY = mask.positionRelativeToLayer ? (layer.top ?? 0) - top : 0;
  const imageData = realMask ? psd.getLayerRealMaskImageData(layer) : psd.getLayerMaskImageData(layer);
  return { ...mask, canvas: undefined, imageData,
    left: (mask.left ?? 0) + shiftX, top: (mask.top ?? 0) + shiftY,
    right: (mask.right ?? 0) + shiftX, bottom: (mask.bottom ?? 0) + shiftY };
}

function editedLayerForExport(psd, layer, text, page) {
  const surface = rasterPsdText(layer, text, page);
  const left = surface?.x ?? layer.left ?? 0;
  const top = surface?.y ?? layer.top ?? 0;
  const width = surface?.width ?? 0;
  const height = surface?.height ?? 0;
  try {
    const imageData = surface?.canvas.getContext("2d").getImageData(0, 0, width, height);
    return { ...layer, left, top, right: left + width, bottom: top + height, text,
      rawData: undefined, canvas: undefined, imageData,
      mask: maskForEditedLayer(psd, layer, layer.mask, left, top, false),
      realMask: maskForEditedLayer(psd, layer, layer.realMask, left, top, true),
    };
  } finally {
    releaseCanvas(surface?.canvas);
  }
}

export function sourceLayersForExport(page, psd) {
  const copy = (children, parent = "") => remainingLayers(children, parent, page.deletedLayers).map(({ layer, key }) => {
    const text = page.layerTextEdits?.get(key);
    const result = text ? editedLayerForExport(psd, layer, text, page) : layer;
    return { ...result, hidden: !layerVisible(layer, key, page.layerVisibility),
      ...(layer.children && { children: copy(layer.children, key) }) };
  });
  return copy(page.layerData?.children ?? []);
}

function bounds(layer) {
  return rect(layer.left ?? 0, layer.top ?? 0, Math.max(0, (layer.right ?? 0) - (layer.left ?? 0)),
    Math.max(0, (layer.bottom ?? 0) - (layer.top ?? 0)));
}

function checkBitmap({ width, height }, maxSide) {
  if (width > maxSide || height > maxSide || width * height > MAX_PSD_PIXELS) {
    throw new Error("Слой или маска слишком велики для предпросмотра в браузере.");
  }
}

function drawSurface(context, surface, offset, opacity, blend) {
  if (!surface) return;
  context.save();
  context.globalAlpha = opacity;
  context.globalCompositeOperation = blend;
  context.drawImage(surface.canvas, surface.x - offset.x, surface.y - offset.y);
  context.restore();
}

function masksFor(layer) {
  return [layer.mask, layer.realMask].filter(mask => mask && !mask.disabled);
}

function applyMasks(psd, layer, surface, maxSide) {
  for (const mask of masksFor(layer)) {
    checkBitmap(bounds(mask), maxSide);
    const bitmap = mask === layer.mask ? psd.getLayerMaskCanvas(layer) : psd.getLayerRealMaskCanvas(layer);
    if (!bitmap) continue;
    try {
      const bitmapContext = bitmap.getContext("2d");
      const pixels = bitmapContext.getImageData(0, 0, bitmap.width, bitmap.height);
      for (let i = 0; i < pixels.data.length; i += 4) pixels.data[i + 3] = pixels.data[i];
      bitmapContext.putImageData(pixels, 0, 0);
      const stencil = canvasOf(surface.canvas.width, surface.canvas.height);
      try {
        const alpha = stencil.getContext("2d");
        const outside = (mask.defaultColor ?? 0) / 255;
        if (outside) {
          alpha.fillStyle = "rgba(0,0,0," + outside + ")";
          alpha.fillRect(0, 0, stencil.width, stencil.height);
        }
        const x = (mask.left ?? 0) + (mask.positionRelativeToLayer ? layer.left ?? 0 : 0) - surface.x;
        const y = (mask.top ?? 0) + (mask.positionRelativeToLayer ? layer.top ?? 0 : 0) - surface.y;
        alpha.clearRect(x, y, bitmap.width, bitmap.height);
        alpha.drawImage(bitmap, x, y);
        drawSurface(surface.canvas.getContext("2d"), { canvas: stencil, x: surface.x, y: surface.y }, surface, 1, "destination-in");
      } finally {
        releaseCanvas(stencil);
      }
    } finally {
      releaseCanvas(bitmap);
    }
  }
}

export async function renderLayerArtwork(psd, page, document, visibility, signal, textEdits = page.layerTextEdits, deletedLayers = page.deletedLayers) {
  const maxSide = pageSideLimit(page.format);
  signal?.throwIfAborted();
  const artwork = canvasOf(page.width, page.height);
  const frame = rect(0, 0, page.width, page.height);
  const textBounds = new Map();
  if (!document?.children?.length) {
    if (!deletedLayers?.has(compositeKey) && layerVisible({}, compositeKey, visibility)) artwork.getContext("2d").drawImage(page.source, 0, 0);
    return { artwork, approximate: false, textBounds };
  }
  let approximate = Boolean(textEdits?.size);
  let visited = 0;
  const textSurfaces = new Map();
  const visible = (layer, key) => opacityOf(layer) > 0 && layerVisible(layer, key, visibility);
  const blend = layer => blendModes[layer.blendMode] ?? "source-over";

  function textSurface(layer, key) {
    if (!textSurfaces.has(key)) {
      const surface = rasterPsdText(layer, textEdits.get(key), page);
      if (surface) textBounds.set(key, rect(surface.x, surface.y, surface.width, surface.height));
      textSurfaces.set(key, surface);
    }
    return textSurfaces.get(key);
  }

  function groupBounds(layer, key) {
    if (!layer.children) return textEdits?.has(key) ? textSurface(layer, key) ?? rect(0, 0, 0, 0) : bounds(layer);
    const boxes = remainingLayers(layer.children, key, deletedLayers).flatMap(({ layer: child, key: childKey }) => {
      return visible(child, childKey) ? [groupBounds(child, childKey)] : [];
    }).filter(box => box.width && box.height);
    return boxes.length ? unionRects(boxes) : rect(0, 0, 0, 0);
  }

  async function raster(layer, key) {
    let surface;
    try {
      if (layer.children) {
        const box = groupBounds(layer, key);
        const clipped = limitRect(box, page.width, page.height);
        if (!clipped.width || !clipped.height) return null;
        surface = { ...clipped, canvas: canvasOf(clipped.width, clipped.height) };
        await paint(surface.canvas.getContext("2d"), surface, layer.children, key);
      } else if (textEdits?.has(key)) {
        surface = textSurface(layer, key);
        if (!surface) return null;
      } else {
        const box = bounds(layer);
        const clipped = limitRect(box, page.width, page.height);
        if (!clipped.width || !clipped.height || !layer.rawData?.channels.some(channel => channel.id >= 0 && channel.data?.length)) return null;
        checkBitmap(box, maxSide);
        const image = psd.getLayerCanvas(layer);
        if (!image) return null;
        surface = { ...box, canvas: image };
      }
      applyMasks(psd, layer, surface, maxSide);
      return surface;
    } catch (error) {
      releaseCanvas(surface?.canvas);
      throw error;
    }
  }

  function noticeFeatures(layer) {
    if (layer.adjustment || layer.effects || layer.vectorMask || layer.blendInteriorElements
      || masksFor(layer).some(mask => mask.userMaskFeather || mask.userMaskDensity != null)
      || (layer.children && layer.blendMode === "pass through" && opacityOf(layer) !== 1)
      || (layer.blendMode && layer.blendMode !== "normal" && layer.blendMode !== "pass through" && !blendModes[layer.blendMode])) {
      approximate = true;
    }
  }

  async function paint(context, offset, children, parent) {
    const layers = remainingLayers(children, parent, deletedLayers);
    for (let index = 0; index < layers.length;) {
      signal?.throwIfAborted();
      const start = index;
      index += 1;
      while (index < layers.length && layers[index].layer.clipping) index += 1;
      const { layer, key } = layers[start];
      if (layer.clipping || !visible(layer, key)) continue;
      noticeFeatures(layer);
      if (++visited % 4 === 0) await yieldToBrowser();
      const clipCount = index - start - 1;
      if (layer.children && (!layer.blendMode || layer.blendMode === "pass through")
        && opacityOf(layer) === 1 && !clipCount && !masksFor(layer).length) {
        await paint(context, offset, layer.children, key);
        continue;
      }
      const surface = await raster(layer, key);
      if (!surface) continue;
      try {
        for (let i = start + 1; i < index; i += 1) {
          const { layer: clipped, key: clippedKey } = layers[i];
          if (!visible(clipped, clippedKey)) continue;
          noticeFeatures(clipped);
          if (blend(clipped) !== "source-over") approximate = true;
          const image = await raster(clipped, clippedKey);
          try {
            drawSurface(surface.canvas.getContext("2d"), image, surface, opacityOf(clipped), "source-atop");
          } finally {
            releaseCanvas(image?.canvas);
          }
        }
        drawSurface(context, surface, offset, opacityOf(layer), blend(layer));
      } finally {
        releaseCanvas(surface.canvas);
      }
    }
  }

  try {
    await paint(artwork.getContext("2d"), frame, document.children, "");
    return { artwork, approximate, textBounds };
  } catch (error) {
    releaseCanvas(artwork);
    throw error;
  } finally {
    for (const surface of textSurfaces.values()) releaseCanvas(surface?.canvas);
  }
}
