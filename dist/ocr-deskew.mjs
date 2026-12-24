import { canvasOf, releaseCanvas } from "./assets.mjs";

const radians = degrees => degrees * Math.PI / 180;

// Italic baselines are horizontal. Align the vertical edges of individual strokes.
export function italicShear({ canvas, ctx }) {
  const { width, height, data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const edges = [[], []];
  let first = height;
  let last = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = (y * width + x) * 4;
      const horizontal = data[i + 4] - data[i - 4];
      const vertical = data[i + width * 4] - data[i - width * 4];
      const weight = Math.abs(horizontal) - Math.abs(vertical) * .7;
      if (weight < 80) continue;
      edges[Number(horizontal > 0)].push({ x, y, weight });
      first = Math.min(first, y);
      last = Math.max(last, y);
    }
  }
  if (last - first < 10 || Math.min(...edges.map(side => side.length)) < 24) return 0;
  const rowsMiddle = (first + last) / 2;
  const margin = Math.ceil((last - first) * .30) + 3;
  const columns = new Float64Array(width + 2 * margin);
  const energy = shear => edges.reduce((sum, side) => {
    columns.fill(0);
    for (const { x, y, weight } of side) {
      const position = x + (y - rowsMiddle) * shear + margin;
      const index = Math.floor(position);
      const next = position - index;
      columns[index] += weight * (1 - next);
      columns[index + 1] += weight * next;
    }
    return columns.reduce((total, value) => total + value * value, sum);
  }, 0);
  const upright = energy(0);
  let best = upright;
  let correction = 0;
  for (const shear of [-.46, -.36, -.26, -.16, -.08, .08, .16, .26, .36, .46]) {
    const value = energy(shear);
    if (value > best) {
      best = value;
      correction = shear;
    }
  }
  return Math.abs(correction) >= .13 && best > upright * 1.13 ? correction : 0;
}

// Text baselines give sharper row profiles when the image is level.
function detectSkew({ data, width, height }) {
  const stride = Math.max(1, Math.ceil(Math.sqrt(width * height / 54_000)));
  const xs = [];
  const ys = [];
  let left = width;
  let right = 0;
  let top = height;
  let bottom = 0;
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      if (data[(y * width + x) * 4] >= 154) continue;
      xs.push(x / stride);
      ys.push(y / stride);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (xs.length < 32 || right - left < Math.max(28, (bottom - top) * 1.6)
    || xs.length * stride ** 2 > (right - left) * (bottom - top) * .60) return null;

  const middle = (left + right) / (2 * stride);
  const margin = Math.ceil((right - left) * .18 / stride) + 3;
  const rows = new Float64Array(Math.ceil(height / stride) + 2 * margin + 3);
  function score(degrees) {
    rows.fill(0);
    const slope = Math.tan(radians(degrees));
    for (let i = 0; i < xs.length; i += 1) {
      const y = ys[i] + margin - (xs[i] - middle) * slope;
      const index = Math.floor(y);
      const fraction = y - index;
      rows[index] += 1 - fraction;
      rows[index + 1] += fraction;
    }
    let energy = 0;
    for (let i = 2; i < rows.length; i += 1) energy += (rows[i] - rows[i - 2]) ** 2;
    return energy;
  }

  const level = score(0);
  let bestAngle = 0;
  let bestScore = level;
  for (let degrees = -18; degrees <= 18; degrees += 2) {
    const energy = score(degrees);
    if (energy > bestScore) {
      bestAngle = degrees;
      bestScore = energy;
    }
  }
  if (!bestAngle || bestScore < level * 1.16) return null;
  const coarse = bestAngle;
  for (let degrees = Math.max(-18, coarse - 1.5); degrees <= Math.min(18, coarse + 1.5); degrees += .5) {
    const energy = score(degrees);
    if (energy > bestScore) {
      bestAngle = degrees;
      bestScore = energy;
    }
  }
  if (Math.abs(bestAngle) < 2.5 || bestScore < level * 1.26) return null;
  const angle = radians(bestAngle);
  const slope = Math.tan(angle);
  let first = Infinity;
  let last = -Infinity;
  for (let i = 0; i < xs.length; i += 1) {
    const y = ys[i] - xs[i] * slope;
    first = Math.min(first, y);
    last = Math.max(last, y);
  }
  return { angle, height: (last - first + 1) * stride * Math.cos(angle) };
}

export function straightenOcrCrop(image, slope = null) {
  const { canvas: original, ctx, scaleX, scaleY } = image;
  if (original.width < 48 || original.height < 20) return image;
  const measured = slope == null ? detectSkew(ctx.getImageData(0, 0, original.width, original.height)) : null;
  const angle = measured?.angle ?? (slope == null ? 0 : Math.atan(slope * scaleY / scaleX));
  if (!angle) return image;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const width = original.width;
  const height = original.height;
  const turnedWidth = width * cos + height * Math.abs(sin);
  const turnedHeight = height * cos + width * Math.abs(sin);
  // Use the straightened ink height to scale small lettering, rather than its tilted bounds.
  const zoom = measured ? Math.max(1, Math.min(2.2, 43 / measured.height, 1450 / Math.max(turnedWidth, turnedHeight))) : 1;
  const canvas = canvasOf(Math.ceil(turnedWidth * zoom), Math.ceil(turnedHeight * zoom));
  const output = canvas.getContext("2d");
  output.fillStyle = "#fff";
  output.fillRect(0, 0, canvas.width, canvas.height);
  output.translate(canvas.width / 2, canvas.height / 2);
  output.rotate(-angle);
  output.scale(zoom, zoom);
  output.drawImage(original, -width / 2, -height / 2);
  releaseCanvas(original);
  const rotation = { cos, sin, zoom, x: width / 2, y: height / 2, cx: canvas.width / 2, cy: canvas.height / 2,
    slope: Math.tan(angle) * scaleX / scaleY };
  return { ...image, canvas, ctx: output, rotation };
}

export function unrotateOcrBounds(bounds, rotation) {
  if (!rotation) return bounds;
  const { cos, sin, zoom, x, y, cx, cy } = rotation;
  const samples = [bounds.x0, (bounds.x0 + bounds.x1) / 2, bounds.x1].flatMap(px =>
    [bounds.y0, (bounds.y0 + bounds.y1) / 2, bounds.y1].map(py => [
      x + ((px - cx) * cos - (py - cy) * sin) / zoom,
      y + ((px - cx) * sin + (py - cy) * cos) / zoom,
    ]));
  return {
    x0: Math.min(...samples.map(point => point[0])), y0: Math.min(...samples.map(point => point[1])),
    x1: Math.max(...samples.map(point => point[0])), y1: Math.max(...samples.map(point => point[1])), samples,
  };
}
