import { canvasOf } from "./assets.mjs";
import { clamp } from "./model.mjs";

export const GRADIENT_TYPES = {
  linear: "Линейный", radial: "Радиальный", angle: "Угловой", reflected: "Зеркальный", diamond: "Ромбовидный",
};

const colorPattern = /^#[\da-f]{6}$/iu;
const validColor = (value, fallback) => typeof value === "string" && colorPattern.test(value) ? value.toLowerCase() : fallback;
const number = (value, fallback, min, max) => Number.isFinite(value) ? clamp(value, min, max) : fallback;
const midpoint = .5;
const rampSize = 256;
const compiled = new WeakMap();
const textures = new WeakMap();

function normalizeStops(stops, key, fallback) {
  if (!Array.isArray(stops) || stops.length < 2) return fallback;
  return stops.map(stop => ({
    location: number(stop.location, 0, 0, 1),
    midpoint: number(stop.midpoint, midpoint, .01, .99),
    [key]: key === "color" ? validColor(stop.color, fallback[0].color) : number(stop.opacity, 1, 0, 1),
  })).sort((a, b) => a.location - b.location);
}

export function normalizeGradient(gradient = {}, foreground = "#1d1920") {
  const start = validColor(gradient.start, foreground);
  const end = validColor(gradient.end, start === "#c1afff" ? "#ffffff" : "#c1afff");
  return {
    type: Object.hasOwn(GRADIENT_TYPES, gradient.type) ? gradient.type : "linear",
    angle: number(gradient.angle, 90, -360, 360),
    scale: number(gradient.scale, 1, .01, 20),
    offset: { x: number(gradient.offset?.x, 0, -100, 100), y: number(gradient.offset?.y, 0, -100, 100) },
    opacity: number(gradient.opacity, 1, 0, 1),
    reverse: Boolean(gradient.reverse),
    dither: Boolean(gradient.dither),
    interpolationMethod: ["linear", "perceptual"].includes(gradient.interpolationMethod) ? gradient.interpolationMethod : "classic",
    colorStops: normalizeStops(gradient.colorStops, "color", [
      { location: 0, midpoint, color: start }, { location: 1, midpoint, color: end },
    ]),
    opacityStops: normalizeStops(gradient.opacityStops, "opacity", [
      { location: 0, midpoint, opacity: 1 }, { location: 1, midpoint, opacity: 1 },
    ]),
  };
}

const rgb = color => [1, 3, 5].map(offset => Number.parseInt(color.slice(offset, offset + 2), 16) / 255);
const linearize = value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
const encode = value => value <= .0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - .055;

function toOklab([r, g, b]) {
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return [.2104542553 * l + .793617785 * m - .0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + .4505937099 * s,
    .0259040371 * l + .7827717662 * m - .808675766 * s];
}

function fromOklab([lightness, a, b]) {
  const l = (lightness + .3963377774 * a + .2158037573 * b) ** 3;
  const m = (lightness - .1055613458 * a - .0638541728 * b) ** 3;
  const s = (lightness - .0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + .2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s,
    -.0041960863 * l - .7034186147 * m + 1.707614701 * s];
}

function colorSpace(color, method) {
  const values = rgb(color);
  if (method === "classic") return values;
  const linear = values.map(linearize);
  return method === "perceptual" ? toOklab(linear) : linear;
}

const mix = (first, last, amount) => first + (last - first) * amount;

function sampleStops(stops, location, interpolate) {
  const right = stops.findIndex(stop => stop.location > location);
  if (right === 0) return stops[0].value;
  if (right < 0) return stops.at(-1).value;
  const [first, last] = [stops[right - 1], stops[right]];
  const position = (location - first.location) / (last.location - first.location);
  const middle = first.midpoint;
  const amount = position <= middle ? position / middle * .5 : .5 + (position - middle) / (1 - middle) * .5;
  return interpolate(first.value, last.value, amount);
}

function sampler(gradient) {
  const method = gradient.interpolationMethod;
  const colors = gradient.colorStops.map(stop => ({ ...stop, value: colorSpace(stop.color, method) }));
  const opacity = gradient.opacityStops.map(stop => ({ ...stop, value: stop.opacity }));
  return (position, applyOptions = true) => {
    const location = applyOptions && gradient.reverse ? 1 - position : position;
    const color = sampleStops(colors, location, (first, last, amount) => first.map((value, i) => mix(value, last[i], amount)));
    const linear = method === "perceptual" ? fromOklab(color) : color;
    const channels = (method === "classic" ? linear : linear.map(encode)).map(value => clamp(value, 0, 1) * 255);
    return [...channels, sampleStops(opacity, location, mix) * (applyOptions ? gradient.opacity : 1)];
  };
}

function compile(value) {
  if (compiled.has(value)) return compiled.get(value);
  const gradient = normalizeGradient(value);
  const sample = sampler(gradient);
  const stops = new Set(Array.from({ length: 33 }, (_, index) => index / 32));
  for (const track of [gradient.colorStops, gradient.opacityStops]) {
    for (const [index, stop] of track.entries()) {
      const next = track[index + 1];
      const position = gradient.reverse ? 1 - stop.location : stop.location;
      stops.add(position);
      if (next?.location === stop.location) stops.add(clamp(position + (gradient.reverse ? .00001 : -.00001), 0, 1));
      if (next) {
        const middle = mix(stop.location, next.location, stop.midpoint);
        stops.add(gradient.reverse ? 1 - middle : middle);
      }
    }
  }
  const valueAt = position => {
    const [r, g, b, a] = sample(position);
    return `rgba(${r.toFixed(2)}, ${g.toFixed(2)}, ${b.toFixed(2)}, ${a.toFixed(4)})`;
  };
  const colors = [...stops].sort((a, b) => a - b).map(position => [position, valueAt(position)]);
  const result = { gradient, sample, colors };
  compiled.set(value, result);
  return result;
}

export function gradientCss(value, strip = false) {
  const { gradient, colors } = compile(value);
  const stops = colors.map(([position, color]) => color + " " + (position * 100).toFixed(3) + "%").join(", ");
  if (strip) return "linear-gradient(to right, " + stops + ")";
  if (gradient.type === "radial" || gradient.type === "diamond") return "radial-gradient(ellipse at center, " + stops + ")";
  if (gradient.type === "angle") return `conic-gradient(from ${gradient.angle + 90}deg, ${stops})`;
  if (gradient.type === "reflected") {
    const mirrored = [...colors.slice(1).reverse().map(([position, color]) => [(.5 - position / 2) * 100, color]),
      ...colors.map(([position, color]) => [(.5 + position / 2) * 100, color])];
    return `linear-gradient(${gradient.angle + 90}deg, ${mirrored.map(([position, color]) => color + " " + position + "%").join(", ")})`;
  }
  return `linear-gradient(${gradient.angle + 90}deg, ${stops})`;
}

export function gradientStopValue(value, key, position) {
  const [red, green, blue, opacity] = compile(value).sample(position, false);
  if (key === "opacity") return opacity;
  return "#" + [red, green, blue].map(channel => Math.round(channel).toString(16).padStart(2, "0")).join("");
}

export function gradientDirection(angle) {
  const radians = angle * Math.PI / 180;
  return [Math.cos(radians), Math.sin(radians)];
}

function fullLength(type, bounds, dx, dy) {
  const span = Math.max(1, Math.abs(dx) * bounds.width + Math.abs(dy) * bounds.height);
  if (type === "linear" || type === "angle") return span;
  if (type === "reflected") return span / 2;
  return Math.max(1, bounds.width, bounds.height) / 2;
}

export function gradientAxis(gradient, bounds) {
  const [dx, dy] = gradientDirection(gradient.angle);
  const length = fullLength(gradient.type, bounds, dx, dy) * gradient.scale;
  const x = bounds.x + bounds.width * (.5 + gradient.offset.x);
  const y = bounds.y + bounds.height * (.5 + gradient.offset.y);
  const first = gradient.type === "linear" ? { x: x - dx * length / 2, y: y - dy * length / 2 } : { x, y };
  return [first, { x: first.x + dx * length, y: first.y + dy * length }];
}

export function gradientFromAxis(gradient, bounds, start, end) {
  const x = end.x - start.x;
  const y = end.y - start.y;
  const span = Math.hypot(x, y);
  if (span < .01) return gradient;
  const center = gradient.type === "linear" ? { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 } : start;
  return {
    ...gradient,
    angle: Math.atan2(y, x) * 180 / Math.PI,
    scale: clamp(span / fullLength(gradient.type, bounds, x / span, y / span), .01, 20),
    offset: {
      x: clamp((center.x - bounds.x) / Math.max(1, bounds.width) - .5, -100, 100),
      y: clamp((center.y - bounds.y) / Math.max(1, bounds.height) - .5, -100, 100),
    },
  };
}

export const gradientHasTransparency = value => {
  const { gradient } = compile(value);
  return gradient.opacity < 1 || gradient.opacityStops.some(stop => stop.opacity < 1);
};

const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

function textureBrush(context, value, bounds, layout, axis, material) {
  const { gradient, sample } = material;
  const [first, end] = axis;
  const length = Math.max(.01, Math.hypot(end.x - first.x, end.y - first.y));
  const [dx, dy] = gradientDirection(gradient.angle);
  const rules = layout.character?.underline ? layout.points * layout.scale.y * layout.vertical * .2 : 0;
  const padding = Math.ceil(Math.max(Math.max(layout.horizontal, layout.vertical) * layout.outline, rules) + 3);
  const x = bounds.x - padding;
  const y = bounds.y - padding;
  const width = bounds.width + padding * 2;
  const height = bounds.height + padding * 2;
  const key = [bounds.x, bounds.y, width, height].join(",");
  let texture = textures.get(value);
  if (texture?.key !== key) {
    const scale = Math.min(1, 768 / Math.max(width, height));
    const canvas = canvasOf(width * scale, height * scale);
    const paint = canvas.getContext("2d");
    const pixels = paint.createImageData(canvas.width, canvas.height);
    const ramp = Array.from({ length: rampSize + 1 }, (_, i) => sample(i / rampSize));
    const position = {
      linear: along => along,
      reflected: along => Math.abs(along),
      radial: (along, across) => Math.hypot(along, across),
      diamond: (along, across) => Math.abs(along) + Math.abs(across),
      angle: (along, across) => ((Math.atan2(-across, along) / (Math.PI * 2)) + 1) % 1,
    }[gradient.type];
    for (let row = 0; row < canvas.height; row += 1) {
      const py = (y + (row + .5) * height / canvas.height - first.y) / length;
      for (let column = 0; column < canvas.width; column += 1) {
        const px = (x + (column + .5) * width / canvas.width - first.x) / length;
        const t = clamp(position(px * dx + py * dy, py * dx - px * dy), 0, 1) * rampSize;
        const before = Math.floor(t);
        const from = ramp[before];
        const to = ramp[Math.min(rampSize, before + 1)];
        const at = (row * canvas.width + column) * 4;
        const noise = gradient.dither ? (bayer[(row % 4) * 4 + column % 4] - 7.5) / 16 : 0;
        for (let channel = 0; channel < 3; channel += 1) pixels.data[at + channel] = mix(from[channel], to[channel], t - before) + noise;
        pixels.data[at + 3] = mix(from[3], to[3], t - before) * 255;
      }
    }
    paint.putImageData(pixels, 0, 0);
    texture = { canvas, key };
    textures.set(value, texture);
  }
  const { canvas } = texture;
  const brush = context.createPattern(canvas, "no-repeat");
  brush.setTransform({ a: width / canvas.width / layout.horizontal, d: height / canvas.height / layout.vertical,
    e: (x - layout.x) / layout.horizontal, f: y / layout.vertical });
  return brush;
}

export function gradientBrush(context, value, layout) {
  const material = compile(value);
  const { gradient, colors } = material;
  const bounds = layout.inkBounds ?? layout.bounds;
  const axis = gradientAxis(gradient, bounds);
  const [first, end] = axis;
  if (gradient.dither || !["linear", "reflected"].includes(gradient.type)) {
    return textureBrush(context, value, bounds, layout, axis, material);
  }
  const [dx, dy] = gradientDirection(gradient.angle);
  const x = (first.x - layout.x) / layout.horizontal;
  const y = first.y / layout.vertical;
  const gx = dx * layout.horizontal;
  const gy = dy * layout.vertical;
  const distance = Math.max(.01, Math.hypot(end.x - first.x, end.y - first.y)) / (gx * gx + gy * gy);
  const reflected = gradient.type === "reflected";
  const brush = context.createLinearGradient(x - gx * distance * Number(reflected), y - gy * distance * Number(reflected),
    x + gx * distance, y + gy * distance);
  if (reflected) {
    for (const [position, color] of colors.slice(1).reverse()) brush.addColorStop(.5 - position / 2, color);
  }
  for (const [position, color] of colors) brush.addColorStop(reflected ? .5 + position / 2 : position, color);
  return brush;
}
