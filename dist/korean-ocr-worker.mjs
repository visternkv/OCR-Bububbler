import { baselineOffsets, levelLettering } from "./ocr-lettering.mjs";
import { italicShear } from "./ocr-deskew.mjs";
import { env, InferenceSession, Tensor } from "./assets/ocr/ppocr/ort.wasm.min.mjs";
import { inkComponents } from "./ink-components.mjs";
import { localInkContrast } from "./ink-contrast.mjs";
import { clamp, limitRect, overlapRatio, padRect, rect, unionRects } from "./model.mjs";
import { characterCount, hasWrittenText, readingKey } from "./ocr-language.mjs";

const files = new URL("./assets/ocr/ppocr/", import.meta.url);
const workerAssets = globalThis.ocrWorkerAssets;
const means = [.485, .456, .406];
const deviations = [.229, .224, .225];
const modelOptions = { executionProviders: ["wasm"] };
env.wasm.numThreads = 1;
if (workerAssets) env.wasm.wasmPaths = { mjs: workerAssets["ort-wasm-simd-threaded.mjs"], wasm: workerAssets["ort-wasm-simd-threaded.wasm"] };

async function asset(name) {
  const response = await fetch(workerAssets?.[name] ?? new URL(name, files));
  if (!response.ok) throw new Error("Не удалось загрузить файл корейского OCR.");
  return response;
}

const load = async name => InferenceSession.create(await (await asset(name)).arrayBuffer(), modelOptions);
let detector;
let recognizer;
let characters;

function surface(width, height) {
  const canvas = new OffscreenCanvas(width, height);
  return { canvas, context: canvas.getContext("2d", { willReadFrequently: true }) };
}

function inputTensor(image, transform, paddedWidth = image.width) {
  const { width, height, data } = image;
  const pixels = paddedWidth * height;
  const values = new Float32Array(3 * pixels);
  const redOffset = 2 * pixels;
  for (let y = 0; y < height; y += 1) {
    const start = y * width * 4;
    const end = start + width * 4;
    let to = y * paddedWidth;
    for (let from = start; from < end; from += 4, to += 1) {
      values[to] = transform(data[from + 2] / 255, 0);
      values[pixels + to] = transform(data[from + 1] / 255, 1);
      values[redOffset + to] = transform(data[from] / 255, 2);
    }
  }
  return new Tensor("float32", values, [1, 3, height, paddedWidth]);
}

const boxesOverlap = (a, b) => Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > Math.min(a.width, b.width) * .4;
const roundToStride = dimension => Math.round(dimension / 32) * 32 || 32;

function mergeRowParts(parts) {
  const rows = [];
  for (const part of parts.sort((a, b) => a.x - b.x)) {
    const neighbor = rows.findLast(row => {
      const gap = part.x - row.x - row.width;
      const overlap = Math.min(row.y + row.height, part.y + part.height) - Math.max(row.y, part.y);
      return gap >= -2 && gap <= Math.min(row.height, part.height) * .75
        && overlap >= Math.max(row.height, part.height) * .58;
    });
    if (neighbor) Object.assign(neighbor, unionRects([neighbor, part]));
    else rows.push(part);
  }
  return rows.sort((a, b) => a.y - b.y);
}

function expandedRow(core, rows, width, height) {
  const pad = core.width * core.height / (core.width + core.height) * .75;
  const middle = core.y + core.height / 2;
  let top = core.y - pad;
  let bottom = core.y + core.height + pad;
  for (const other of rows) {
    if (other === core || !boxesOverlap(core, other)) continue;
    const otherMiddle = other.y + other.height / 2;
    const boundary = (middle + otherMiddle) / 2;
    if (otherMiddle < middle && boundary < core.y) top = Math.max(top, boundary);
    if (otherMiddle > middle && boundary > core.y + core.height) bottom = Math.min(bottom, boundary);
  }
  return limitRect(rect(core.x - pad, top, core.width + pad * 2, bottom - top), width, height);
}

async function detect(source) {
  const width = roundToStride(source.width);
  const height = roundToStride(source.height);
  const { context } = surface(width, height);
  context.drawImage(source, 0, 0, width, height);
  const net = await (detector ??= load("ch_PP-OCRv5_det_mobile.onnx"));
  const input = inputTensor(context.getImageData(0, 0, width, height), (value, channel) => (value - means[channel]) / deviations[channel]);
  const { data, dims } = (await net.run({ [net.inputNames[0]]: input }))[net.outputNames[0]];
  const cols = dims.at(-1), rows = dims.at(-2);
  const sx = source.width / cols, sy = source.height / rows;
  const mask = new Uint8Array(data.length);
  for (let i = 0; i < mask.length; i += 1) mask[i] = Number(data[i] >= .32);
  const cores = inkComponents(mask, cols, rows).filter(part => part.w >= 8 && part.h >= 4
    && part.w >= part.h * 1.25 && part.fill >= .28).flatMap(part => {
    let total = 0;
    for (let y = part.top; y <= part.bottom; y += 1) {
      for (let x = part.left; x <= part.right; x += 1) total += data[y * cols + x];
    }
    return total / (part.w * part.h) >= .47
      ? [rect(part.left * sx, part.top * sy, part.w * sx, part.h * sy)] : [];
  });
  const joined = mergeRowParts(cores);
  return joined.map(core => expandedRow(core, joined, source.width, source.height));
}

function decode({ data, dims }, dictionary) {
  const steps = dims.at(-2), size = dims.at(-1);
  let last = -1;
  let text = "";
  const scores = [];
  const glyphSteps = [];
  const glyphScores = [];
  for (let step = 0; step < steps; step += 1) {
    const offset = step * size;
    let index = 0;
    for (let i = 1; i < size; i += 1) {
      if (data[offset + i] > data[offset + index]) index = i;
    }
    if (index && index !== last) {
      const token = dictionary[index];
      text += token;
      if (token.trim()) scores.push(data[offset + index]);
      for (const glyph of token) if (hasWrittenText(glyph)) {
        glyphSteps.push(step);
        glyphScores.push(data[offset + index]);
      }
    }
    last = index;
  }
  const confidence = scores.reduce((sum, score) => sum + score, 0) / Math.max(1, scores.length);
  const glyphMinimum = glyphScores.length ? Math.min(...glyphScores) : 0;
  return { text: text.trim(), confidence, minimum: scores.length ? Math.min(...scores) : 0, glyphMinimum, glyphSteps };
}

function restoreWordSpaces({ data, width, height }, text) {
  if (!/^[가-힣]{6,30}$/u.test(text)) return text;
  const spans = [];
  const gap = width / text.length * .22;
  for (let x = 0; x < width; x += 1) {
    let bright = 0;
    for (let y = 0; y < height && bright < 3; y += 1) {
      const p = (y * width + x) * 4;
      if (Math.min(data[p], data[p + 1], data[p + 2]) >= 205) bright += 1;
    }
    if (bright < 3) continue;
    const span = spans.at(-1);
    if (span && x - span.end <= gap) span.end = x;
    else spans.push({ start: x, end: x });
  }
  if (spans.length < 2 || spans.length > Math.ceil(text.length / 2)) return text;
  const widths = spans.map(span => span.end - span.start + 1);
  const advance = widths.reduce((sum, value) => sum + value, 0) / text.length;
  const lengths = widths.map(value => Math.round(value / advance));
  if (lengths.reduce((sum, count) => sum + count, 0) !== text.length
    || lengths.some((count, i) => count === 0 || Math.abs(widths[i] / advance - count) > .29)) return text;
  // Insert a space only where a visible gap separates whole Hangul glyphs.
  let offset = 0;
  return lengths.map(count => {
    const word = text.slice(offset, offset + count);
    offset += count;
    return word;
  }).join(" ");
}

function firstWordInkHeight(context, pixels, text, glyphSteps, pixelsPerStep) {
  const word = text.match(/\S+/gu)?.find(hasWrittenText);
  if (!word) return;
  const end = characterCount(word);
  // The midpoint of the adjacent CTC glyph positions separates the word crops.
  const next = glyphSteps[end];
  const right = next === undefined ? pixels.width
    : clamp(Math.ceil((glyphSteps[end - 1] + next + 1) * pixelsPerStep / 2), 2, pixels.width);
  const image = right === pixels.width ? pixels : context.getImageData(0, 0, right, pixels.height);
  const contrast = localInkContrast(image, 3);
  const rows = new Uint16Array(image.height);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < right; x += 1) rows[y] += Number(contrast[y * right + x] >= 22);
  }
  const minimum = Math.max(2, Math.ceil(Math.max(...rows) * .16));
  let first = rows.findIndex(marked => marked >= minimum);
  if (first < 0) return;
  let last = rows.findLastIndex(marked => marked >= minimum);
  // Keep thin ascenders and descenders while limiting the reach into the backdrop.
  const extension = Math.ceil((last - first + 1) * .22);
  const top = first - extension;
  const bottom = last + extension;
  while (first > top && rows[first - 1] >= 2) first -= 1;
  while (last < bottom && rows[last + 1] >= 2) last += 1;
  return last - first + 1;
}

async function recognize(source, box) {
  const height = 48;
  const width = clamp(Math.ceil(box.width / box.height * height), 8, 1152);
  const { context } = surface(width, height);
  context.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, width, height);
  const [net, dictionary] = await Promise.all([
    recognizer ??= load("korean_PP-OCRv5_rec_mobile.onnx"),
    characters ??= asset("korean-dict.txt").then(response => response.text())
      .then(text => ["", ...text.replace(/\r?\n$/u, "").split(/\r?\n/u), " "]),
  ]);
  const pixels = context.getImageData(0, 0, width, height);
  const inputWidth = Math.max(320, Math.ceil(width / 8) * 8);
  const input = inputTensor(pixels, value => value * 2 - 1, inputWidth);
  const output = (await net.run({ [net.inputNames[0]]: input }))[net.outputNames[0]];
  if (output.dims.at(-1) !== dictionary.length) throw new Error("Словарь корейского OCR не совпадает с моделью.");
  const { glyphSteps, text: rawText, ...reading } = decode(output, dictionary);
  const text = restoreWordSpaces(pixels, rawText);
  const measured = firstWordInkHeight(context, pixels, text, glyphSteps, inputWidth / output.dims.at(-2));
  const firstWordHeight = measured && measured * box.height / height;
  return { box, ...reading, text, firstWordHeight };
}

// Motion trails can occupy more of a short word's detection box than its
// strokes. Measure the dark print on a light field, ignoring the pale trails.
function darkWordBounds(pixels, stride, box, search = false) {
  const left = Math.floor(box.x), top = Math.floor(box.y);
  const w = Math.ceil(box.x + box.width) - left, h = Math.ceil(box.y + box.height) - top;
  const rows = new Uint16Array(h), cols = new Uint16Array(w);
  let pale = 0, dark = 0;
  for (let y = 0; y < h; y++) {
    let i = ((top + y) * stride + left) * 4;
    for (let x = 0; x < w; x++, i += 4) {
      if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) < 135) {
        rows[y]++;
        cols[x]++;
        dark++;
      } else if (Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) >= 205) pale++;
    }
  }
  if (pale < w * h * .5 || dark < w * h * .026) return null;
  const marked = n => n >= Math.max(2, h * .025);
  const x = cols.findIndex(marked), y = rows.findIndex(marked);
  const width = cols.findLastIndex(marked) - x + 1, height = rows.findLastIndex(marked) - y + 1;
  if (x < 0 || y < 0 || height < h * .38 || width < w * (search ? .4 : .58) || width < height * 1.25) return null;
  // A clear break between rows is not blur. Leave their individual readings alone.
  let gap = 0;
  for (let i = y; i < y + height; i++) {
    gap = marked(rows[i]) ? 0 : gap + 1;
    if (gap >= height * .16) return null;
  }
  return rect(left + x, top + y, width, height);
}

// Re-read the printed strokes in isolation. Strong motion trails are often
// larger than the word itself, but much lighter than the solid ink.
async function readCleanLine(source, ink, short, second = false) {
  const { canvas, context } = surface(ink.width, ink.height);
  context.drawImage(source, ink.x, ink.y, ink.width, ink.height, 0, 0, ink.width, ink.height);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < image.data.length; i += 4) {
    const shade = Math.max(image.data[i], image.data[i + 1], image.data[i + 2]);
    image.data[i] = image.data[i + 1] = image.data[i + 2] = (shade - 46) * 1.72;
  }
  const shifts = !short && !second && baselineOffsets(image);
  if (shifts) levelLettering(image, shifts);
  context.putImageData(image, 0, 0);
  const shear = short && second ? italicShear({ canvas, ctx: context }) : 0;
  // Additional horizontal sampling separates thin, closely spaced strokes.
  const stretch = short ? 1 : second ? 1.38 : 1.2;
  const margin = short ? (second && !shear ? .17 : .10) : (second ? .06 : .04);
  const pad = Math.ceil(ink.height * margin);
  const rim = Math.ceil(pad + Math.abs(shear) * ink.height / 2);
  const clean = surface(Math.ceil(ink.width * stretch) + rim * 2, ink.height + pad * 2);
  clean.context.fillStyle = "#fff";
  clean.context.fillRect(0, 0, clean.canvas.width, clean.canvas.height);
  clean.context.transform(stretch, 0, shear, 1, rim - shear * ink.height / 2, pad);
  clean.context.drawImage(canvas, 0, 0);
  const result = await recognize(clean.canvas, rect(0, 0, clean.canvas.width, clean.canvas.height));
  return { ...result, box: ink };
}

function bestLine(readings) {
  const usable = readings.filter(r => /^[가-힣][가-힣 .,!?"'…~-]*$/u.test(r.text) && characterCount(r.text) >= 2);
  const score = r => r.confidence * .66 + r.glyphMinimum * .34
    + (usable.some(other => other !== r && readingKey(other.text) === readingKey(r.text)) ? .04 : 0);
  usable.sort((a, b) => score(b) - score(a));
  const best = usable[0];
  if (!best) return readings[0];
  const agreement = usable.filter(r => r !== best && readingKey(r.text) === readingKey(best.text));
  if (agreement.some(r => r.confidence >= .79 && r.glyphMinimum >= .42)
    || agreement.length >= 2 && agreement.every(r => r.confidence >= .7)) best.confirmed = true;
  const spaced = agreement.find(r => r.confidence >= .76 && r.text.includes(" "));
  if (spaced && !best.text.includes(" ") && /^[가-힣 ]+[.!?…]*$/u.test(spaced.text) && /^[가-힣]+[.!?…]*$/u.test(best.text)) {
    best.text = spaced.text.replace(/[.!?…]+$/u, "") + best.text.slice(characterCount(best.text));
  }
  const marked = agreement.find(r => r.minimum >= .51 && /[.!?…]$/u.test(r.text));
  if (marked && /[가-힣]$/u.test(best.text)) best.text += marked.text.slice(-1);
  return best;
}

// Do not use up all local retries on earlier lines on a busy page.
// If the detector missed a blurred word, look for uninterrupted dark
// strokes extending beyond both counters before trying the larger crop.
function prioritizeWords(boxes, hints, pixels, width, height) {
  for (const pair of hints) {
    const match = boxes.findIndex(b => b.height > pair.height * 1.3 && b.width > pair.width * 2
      && overlapRatio(pair, b) > .95);
    if (match >= 0) {
      boxes.unshift(...boxes.splice(match, 1));
      continue;
    }
    const search = padRect(pair, pair.height * 3.1, pair.height * .96, width, height);
    const ink = darkWordBounds(pixels, width, search, true);
    if (ink && ink.height >= pair.height * 1.35 && ink.width >= pair.width * 2.4
      && overlapRatio(pair, ink) >= .98 && ink.y < pair.y && ink.y + ink.height > pair.y + pair.height) {
      boxes.unshift(padRect(ink, ink.height * .1, ink.height * .1, width, height));
    }
  }
}

export async function readKoreanTile({ pixels, width, height, alreadyRead = [], hints = [] }) {
  const { canvas, context } = surface(width, height);
  context.putImageData(new ImageData(pixels, width, height), 0, 0);
  const boxes = await detect(canvas);
  prioritizeWords(boxes, hints, pixels, width, height);
  const output = [];
  let retries = 12;
  for (const box of boxes.slice(0, 48)) {
    if (alreadyRead.some(known => known.width >= box.width * .91 && overlapRatio(box, known) >= .76)) continue;
    let reading = await recognize(canvas, box);
    const ink = box.height >= 18 && box.width <= box.height * 14 && darkWordBounds(pixels, width, box);
    if (ink) {
      const short = ink.width < ink.height * 3.3 && characterCount(reading.text) <= 3;
      const readings = [reading];
      if (retries && (reading.glyphMinimum < .94 || reading.confidence < .94 || reading.minimum < .58)) {
        retries--;
        readings.push(await readCleanLine(canvas, ink, short));
        reading = bestLine(readings);
        if (retries && (reading.glyphMinimum < .94 || reading.confidence < .94)) {
          retries--;
          readings.push(await readCleanLine(canvas, ink, short, true));
          reading = bestLine(readings);
        }
      }
      if (short && /^[가-힣]{2,4}[.!?…~]*$/u.test(reading.text)) {
        reading.box = ink;
        reading.firstWordHeight = ink.height;
        reading.tightWord = true;
      }
    }
    output.push(reading);
  }
  return output;
}

if (typeof self !== "undefined") {
  let queue = Promise.resolve();
  self.addEventListener("message", ({ data: { id, ...image } }) => {
    queue = queue.then(async () => {
      try {
        self.postMessage({ id, lines: await readKoreanTile(image) });
      } catch (error) {
        self.postMessage({ id, error: error.message });
      }
    });
  });
}
