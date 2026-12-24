import { canvasOf, releaseCanvas } from "./assets.mjs";

export const LAYER_EFFECT_PRESETS = {
  dropShadow: { label: "Тень", color: "#000000", opacity: 65, size: 8, distance: 6, angle: 120 },
  innerShadow: { label: "Внутренняя тень", color: "#000000", opacity: 65, size: 5, distance: 4, angle: 120 },
  outerGlow: { label: "Внешнее свечение", color: "#c1afff", opacity: 75, size: 12 },
  innerGlow: { label: "Внутреннее свечение", color: "#ffffff", opacity: 70, size: 5 },
};

export const EFFECT_PRESETS = {
  ...LAYER_EFFECT_PRESETS,
  gaussianBlur: { label: "Размытие по Гауссу", radius: 4 },
  motionBlur: { label: "Размытие в движении", distance: 14, angle: 0 },
};

export function letteringEffect(spot, key) {
  const saved = spot.effects?.[key];
  return { ...EFFECT_PRESETS[key], ...saved, underLayer: saved?.underLayer !== false };
}

export function letteringStyles(spot, { visibleOnly = false } = {}) {
  return ["dropShadow", "outerGlow", "innerGlow", "innerShadow"].flatMap(name => {
    if (!spot.effects?.[name]) return [];
    const effect = letteringEffect(spot, name);
    if (visibleOnly && (!effect.enabled || !effect.opacity || (!effect.size && !effect.distance))) return [];
    return [[name, effect]];
  });
}

export function letteringBlurs(spot) {
  const gaussian = letteringEffect(spot, "gaussianBlur");
  const motion = letteringEffect(spot, "motionBlur");
  return {
    gaussian: gaussian.enabled && gaussian.radius > 0 ? gaussian : null,
    motion: motion.enabled && motion.distance > 0 ? motion : null,
  };
}

function offsetFor(effect) {
  const radians = (effect.angle ?? 0) * Math.PI / 180;
  const distance = effect.distance ?? 0;
  return { x: -distance * Math.cos(radians), y: distance * Math.sin(radians) };
}

function paintEffect(context, scratch, ink, effect, inner = false) {
  const mask = scratch.getContext("2d");
  const { width, height } = scratch;
  const { x, y } = offsetFor(effect);
  mask.clearRect(0, 0, width, height);
  mask.save();
  // Move the source outside the bitmap so only the displaced, blurred alpha is drawn.
  mask.shadowColor = "#000";
  mask.shadowBlur = effect.size;
  mask.shadowOffsetX = width + x;
  mask.shadowOffsetY = y;
  mask.drawImage(ink, -width, 0);
  mask.restore();

  mask.save();
  if (inner) {
    mask.globalCompositeOperation = "source-out";
    mask.drawImage(ink, 0, 0);
  }
  mask.globalCompositeOperation = "source-in";
  mask.fillStyle = effect.color;
  mask.fillRect(0, 0, width, height);
  mask.restore();

  context.save();
  context.globalAlpha = effect.opacity / 100;
  context.drawImage(scratch, 0, 0);
  context.restore();
}

function directionalBlur(source, first, second, distance, x, y) {
  const samples = 2 ** Math.ceil(Math.log2(Math.ceil(distance) + 1));
  const spacing = distance / (samples - 1);
  // Each pair of shifted averages doubles the number of equally weighted samples.
  for (let copies = 1; copies < samples; copies *= 2) {
    const destination = source === first ? second : first;
    const context = destination.getContext("2d");
    const dx = x * copies * spacing / 2;
    const dy = y * copies * spacing / 2;
    context.clearRect(0, 0, destination.width, destination.height);
    context.save();
    context.globalCompositeOperation = "lighter";
    context.globalAlpha = .5;
    context.drawImage(source, -dx, -dy);
    context.drawImage(source, dx, dy);
    context.restore();
    source = destination;
  }
  return source;
}

function gaussianBlur(source, first, second, radius) {
  const context = first.getContext("2d");
  if (typeof context.filter === "string") {
    context.clearRect(0, 0, first.width, first.height);
    context.save();
    context.filter = `blur(${radius}px)`;
    context.drawImage(source, 0, 0);
    context.restore();
    return first;
  }
  // Three separable box filters approximate a Gaussian where canvas filters are unavailable.
  for (let pass = 0; pass < 3; pass += 1) {
    source = directionalBlur(source, first, second, radius * 2, 1, 0);
    source = directionalBlur(source, first, second, radius * 2, 0, 1);
  }
  return source;
}

function blurLettering(source, { gaussian, motion }, scratch, spare) {
  let canvas = gaussian ? gaussianBlur(source, scratch, spare, gaussian.radius) : source;
  if (motion) {
    const radians = motion.angle * Math.PI / 180;
    canvas = directionalBlur(canvas, scratch, spare, motion.distance, Math.cos(radians), -Math.sin(radians));
  }
  return canvas;
}

export function renderEffectLettering(target, measureBounds, spot, layout, drawInk, { blurs = letteringBlurs(spot), keepBlurLayers = false } = {}) {
  const styles = letteringStyles(spot, { visibleOnly: true });
  const { gaussian, motion } = blurs;
  if (!styles.length && !gaussian && !motion) return null;

  const stylePadding = Math.max(0, ...styles.map(([, effect]) => effect.size * 2 + (effect.distance ?? 0)));
  const padding = Math.ceil(stylePadding + (gaussian?.radius ?? 0) * 3 + (motion?.distance ?? 0) / 2) + 2;
  const bounds = measureBounds();
  const left = Math.max(-padding, Math.floor(bounds.x) - padding);
  const top = Math.max(-padding, Math.floor(bounds.y) - padding);
  const width = Math.min(target.width + padding, Math.ceil(bounds.x + bounds.width) + padding) - left;
  const height = Math.min(target.height + padding, Math.ceil(bounds.y + bounds.height) + padding) - top;
  if (width <= 0 || height <= 0) return null;

  const buffers = [];
  const makeBuffer = () => {
    const canvas = canvasOf(width, height);
    buffers.push(canvas);
    return canvas;
  };
  const makeInk = includeStroke => {
    const canvas = makeBuffer();
    const context = canvas.getContext("2d");
    context.save();
    context.translate(-left, -top);
    drawInk(context, { includeStroke, applyOpacity: false });
    context.restore();
    return canvas;
  };
  const ink = makeInk(false);
  const original = layout.outline > 0 ? makeInk(true) : ink;
  const scratch = makeBuffer();
  const spare = gaussian || motion ? makeBuffer() : null;
  const canvas = keepBlurLayers ? null : makeBuffer();
  const context = canvas?.getContext("2d");
  const paintStyles = (target, underLayer) => {
    for (const [name, effect] of styles) {
      if (effect.underLayer === underLayer) paintEffect(target, scratch, ink, effect, name.startsWith("inner"));
    }
  };

  const styleLayers = [];
  const finishStyles = underLayer => {
    if (context) paintStyles(context, underLayer);
    else if (styles.some(([, effect]) => effect.underLayer === underLayer)) {
      const raster = makeBuffer();
      paintStyles(raster.getContext("2d"), underLayer);
      styleLayers.push({ canvas: raster, underLayer });
    }
  };

  finishStyles(true);
  const blurLayers = [];
  const directBlurs = {};
  for (const [kind, blur] of Object.entries(blurs)) {
    if (!blur) continue;
    if (!blur.underLayer) {
      directBlurs[kind] = blur;
      continue;
    }
    // A blur beneath the lettering always starts from the unmodified text.
    const filter = { [kind]: blur };
    const blurred = blurLettering(original, filter, scratch, spare);
    if (keepBlurLayers) {
      const copy = makeBuffer();
      copy.getContext("2d").drawImage(blurred, 0, 0);
      blurLayers.push({ canvas: copy, source: original, blurs: filter, underLayer: true });
    } else context.drawImage(blurred, 0, 0);
  }

  if (directBlurs.gaussian || directBlurs.motion) {
    const foreground = styles.some(([, effect]) => !effect.underLayer) ? makeBuffer() : original;
    if (foreground !== original) {
      const frontContext = foreground.getContext("2d");
      frontContext.drawImage(original, 0, 0);
      paintStyles(frontContext, false);
    }
    const blurred = blurLettering(foreground, directBlurs, scratch, spare);
    if (keepBlurLayers) blurLayers.push({ canvas: blurred, source: foreground, blurs: directBlurs, underLayer: false });
    else context.drawImage(blurred, 0, 0);
  } else {
    context?.drawImage(original, 0, 0);
    finishStyles(false);
  }

  const retained = new Set([canvas, ...styleLayers.map(layer => layer.canvas), ...blurLayers.flatMap(layer => [layer.canvas, layer.source])]);
  for (const buffer of buffers) if (!retained.has(buffer)) releaseCanvas(buffer);
  return { canvas, blurLayers, styleLayers, left, top, width, height };
}

export function drawEffectLettering(target, measureBounds, spot, layout, drawInk) {
  const opacity = layout.character.opacity / 100;
  if (!opacity) return;
  const rendered = renderEffectLettering(target.canvas, measureBounds, spot, layout, drawInk);
  if (!rendered) {
    drawInk(target, { applyOpacity: true });
    return;
  }
  target.save();
  target.globalAlpha *= opacity;
  target.drawImage(rendered.canvas, rendered.left, rendered.top);
  target.restore();
  releaseCanvas(rendered.canvas);
}
