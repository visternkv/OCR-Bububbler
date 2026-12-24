import fflate from "../../dist/assets/vendor/fflate.js";
import { canvasOf, releaseCanvas } from "../../dist/assets.mjs";
import { readPageSelection, recognizePage } from "../../dist/page.mjs";
import { createOcrSession, scanSelection, sortText } from "../../dist/ocr.mjs";
import { readNumberedTranslationFile } from "../../dist/translation-file.mjs";
import { clamp, unionRects } from "../../dist/model.mjs";
import { wrapText } from "../../dist/lettering-block.mjs";
import { offlineOcr } from "./offline-ocr.mjs";
import { CHANNEL } from "./transport.mjs";
import { bubbleSizeRange, originalMeasure, originalTargetPx } from "./font-size.mjs";
import { groupInBubbles } from "./bubble-groups.mjs";
import { retryNearby } from "./nearby-ocr.mjs";

const macWorker = !window.uxpHost && window.webkit?.messageHandlers?.ocr;
const localWorker = window.uxpHost ? null : macWorker || window.chrome?.webview;
const host = window.uxpHost ?? {
  postMessage(message) { localWorker.postMessage(JSON.stringify(message)); },
};
const reply = (kind, data = {}) => host.postMessage({ channel: CHANNEL, kind, ...data });

// Safari shipped AbortSignal.any after the first version with local WebViews.
if (!AbortSignal.any) {
  AbortSignal.any = signals => {
    const controller = new AbortController();
    const stop = ({ target }) => controller.abort(target.reason);
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      signal.addEventListener("abort", stop, { once: true, signal: controller.signal });
    }
    return controller.signal;
  };
}

let scan;
let upload;
let loadedTranslation;
let idleTimer;
const idleMs = 45_000;
const maxScans = 12;

async function stopScan() {
  clearTimeout(idleTimer);
  const previous = scan;
  scan = null;
  previous?.controller.abort();
  await previous?.session.close();
}

async function startScan(language) {
  clearTimeout(idleTimer);
  if (scan && (scan.active || scan.language !== language)) await stopScan();
  if (!scan) {
    const controller = new AbortController();
    scan = { controller, language, session: createOcrSession(controller.signal, language, 1, offlineOcr), uses: 0 };
  }
  scan.uses += 1;
  scan.active = true;
}

function finishScan() {
  if (!scan || scan.failed || scan.uses >= maxScans) return stopScan();
  scan.active = false;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => stopScan().catch(console.warn), idleMs);
}

async function readTile({ tile, raster, layers, precise }, bytes, report) {
  if (!scan?.active) throw new Error("Начните распознавание заново.");
  const { language, controller, session } = scan;
  const canvas = canvasOf(tile.width, tile.height);
  try {
    if (raster.width && raster.height) {
      const { x, y, width, height, components } = raster;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      const image = context.createImageData(width, height);
      if (raster.png) {
        const snapshot = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        try {
          if (snapshot.width !== width || snapshot.height !== height) throw new Error("Размер снимка OCR изменился.");
          context.drawImage(snapshot, 0, 0);
          image.data.set(context.getImageData(0, 0, width, height).data);
        } finally {
          snapshot.close();
        }
      } else if (components === 4) {
        // Inflate RGBA into the canvas buffer instead of copying a second full tile.
        fflate.inflateSync(bytes, { out: new Uint8Array(image.data.buffer) });
      } else {
        const data = fflate.inflateSync(bytes, { out: new Uint8Array(width * height * components) });
        for (let from = 0, to = 0; from < data.length; from += 3, to += 4) {
          image.data[to] = data[from];
          image.data[to + 1] = data[from + 1];
          image.data[to + 2] = data[from + 2];
          image.data[to + 3] = 255;
        }
      }
      if (language === "kor" && components === 4) {
        // The transparent artwork can contain opaque pink glow surrounding black glyphs.
        // Preserve the alpha channel and leave the dark letter cores and saturated rays intact.
        const pixels = image.data;
        for (let i = 0; i < pixels.length; i += 4) {
          const red = pixels[i];
          const green = pixels[i + 1];
          const blue = pixels[i + 2];
          if (red >= 230 && green >= 175 && red - green >= 16 && green >= blue && pixels[i + 3] >= 185) {
            pixels[i + 1] = red;
            pixels[i + 2] = red;
          }
        }
      }
      context.putImageData(image, x, y);
    }
    const options = { signal: controller.signal, language, detailed: language === "kor" };
    let result;
    if (precise) {
      // The selection defines one phrase, even if its lines have no enclosing contour.
      const box = { x: 0, y: 0, width: tile.width, height: tile.height };
      const lines = layers.length ? sortText(layers)
        : await scanSelection(canvas, box, { ...options, session, progress: report });
      if (!lines.length) return { spots: [], ocrError: false };
      result = { spots: [{
        source: layers.length ? "layer" : "ocr", box,
        original: lines.map(line => line.original).join("\n"),
        inkBoxes: lines.map(line => ({ box: line.ink, original: line.original, vertical: line.vertical })),
        firstWordSize: lines.find(line => line.firstWordSize)?.firstWordSize,
        recommendedSize: Math.min(box.height / lines.length * .68, box.width * .22),
        confidence: layers.length ? null : Math.min(...lines.map(line => line.confidence)),
      }], ocrError: false };
    } else {
      result = await recognizePage({ source: canvas, width: tile.width, height: tile.height, layers }, report, session, options);
      result.spots = groupInBubbles(canvas, result.spots);
      result.spots = await retryNearby(canvas, result.spots, box => {
        report("Перепроверяем близкие реплики", 98);
        return readPageSelection({ source: canvas }, box, { ...options, session });
      }, options.signal);
    }
    const cjk = language === "jpn" || language === "chi_sim";
    const spots = result.spots.map(spot => ({
      original: cjk && spot.source === "ocr" ? spot.original.replace(
        /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々、])[ \t]+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々、])/gu, "$1",
      ) : spot.original,
      box: spot.box,
      ink: unionRects(spot.inkBoxes.map(item => item.box)),
      firstWord: originalMeasure(spot),
      ...(spot.roundBody && { roundBody: true }),
      ...(spot.tightWord && spot.inkBoxes.length === 1 && { tightWord: true }),
      // Retain individual rows until the overlapping Photoshop tiles have
      // been reconciled. The space between two rows isn't printed ink.
      ...(language === "kor" && spot.source === "ocr" && {
        hangulRows: spot.inkBoxes.filter(item => !item.vertical && item.layerKey == null
          && item.box.width > item.box.height && (item.original.match(/[가-힣]/gu)?.length ?? 0) >= 3)
          .map(item => item.box),
      }),
      recommendedSize: spot.recommendedSize,
      confidence: spot.confidence,
    }));
    return { spots, ocrError: result.ocrError };
  } finally {
    releaseCanvas(canvas);
  }
}

// Photoshop's style ranges use UTF-16 positions in the final point text,
// including inserted CRs. Only whitespace can change during wrapping.
function weightRanges(source, weights, contents, offset = 0) {
  const ranges = [];
  for (let i = 0; i < contents.length; i++) {
    if (/\s/u.test(contents[i])) continue;
    while (offset < source.length && /\s/u.test(source[offset])) offset++;
    const bold = Boolean(weights[offset++]);
    const last = ranges.at(-1);
    if (last?.bold === bold) continue;
    if (last) last.to = i;
    ranges.push({ from: last ? i : 0, to: contents.length, bold });
  }
  return ranges;
}

function prepareText(context, spot, text, style, resolution, range, weights) {
  const { font, character, autoSize } = style;
  const italic = character.italic || /italic|oblique/iu.test(font.style);
  const bold = weights ? Boolean(weights[0]) : character.bold || /bold|black|heavy/iu.test(font.style);
  const mixed = weights?.some(weight => Boolean(weight) !== bold);
  const fontAt = (pixels, heavy = bold) => (italic ? "italic " : "") + (heavy ? "bold " : "")
    + pixels + "px " + JSON.stringify(font.family) + ", sans-serif";
  const pixelsPerPoint = resolution / 72;
  const target = character.size == null || style.followOriginal
    ? originalTargetPx(spot.firstWord, context, fontAt, character.height) : null;
  const fromOriginal = target != null;
  const estimated = clamp(Math.round((spot.recommendedSize || 24) / pixelsPerPoint), autoSize?.min ?? 1, autoSize?.max ?? 50);
  const { width, height } = spot.box;
  const maxWidth = Math.max(1, width * .92 * 100 / character.width);
  // Use the original measurement only once. A fixed template or an edited layer
  // keeps its own size. Fit by the box only when no source size was available.
  let pixels = fromOriginal ? clamp(target, .01 * pixelsPerPoint, 1296 * pixelsPerPoint)
    : character.size != null ? character.size * pixelsPerPoint : Math.max(1, Math.floor(estimated * pixelsPerPoint));
  if (range) pixels = clamp(pixels, range.min, range.max);
  const minimum = fromOriginal || character.size != null ? pixels : Math.min(pixels, Math.max(1, range?.min ?? 1));
  const splitAt = Math.max(minimum, pixels * .8);
  const horizontalWords = /[\p{Script=Cyrillic}\p{Script=Latin}]/u.test(text);
  while (true) {
    context.font = fontAt(pixels);
    const spacing = pixels * character.tracking / 1000;
    const measure = (line, offset) => {
      const visible = character.upper ? line.toLocaleUpperCase("ru") : line;
      let width = 0;
      if (mixed && offset != null) {
        for (const run of weightRanges(text, weights, line, offset)) {
          context.font = fontAt(pixels, run.bold);
          const part = line.slice(run.from, run.to);
          width += context.measureText(character.upper ? part.toLocaleUpperCase("ru") : part).width;
        }
        context.font = fontAt(pixels);
      } else width = context.measureText(visible).width;
      return width + Math.max(0, visible.length - 1) * spacing;
    };
    // The width of an OCR fragment can be just one glyph. Word boundaries
    // take priority over that estimate. Keep the real box for overflow checks.
    const keepWords = horizontalWords && pixels <= splitAt;
    const widthLimit = keepWords && maxWidth < measure("Три") ? measure("Три слова") : maxWidth;
    const lines = wrapText(context, text, widthLimit, (line, offset) => {
      const width = measure(line, offset);
      return keepWords && !line.includes(" ") ? Math.min(width, widthLimit) : width;
    }, pixels <= splitAt && !horizontalWords);
    const lineHeight = pixels * character.height / 100;
    const leading = character.leading == null ? lineHeight * 1.18 : character.leading * pixelsPerPoint;
    if (lines && (lineHeight + (lines.length - 1) * leading <= height * .94 || pixels <= minimum)) {
      const contents = lines.join("\r");
      return { number: spot.number, contents, fontSize: pixels, fromOriginal, box: spot.box,
        ...(weights && { weights: weightRanges(text, weights, contents) }) };
    }
    pixels = Math.max(minimum, pixels - Math.max(1, Math.floor(pixelsPerPoint / 2)));
  }
}

async function loadTranslation({ name, token }, bytes) {
  const weightsByNumber = new Map();
  const phrases = await readNumberedTranslationFile(new File([bytes], name), { weightsByNumber });
  const parsed = { name, token, phrases, weightsByNumber, total: [...phrases.values()].filter(Boolean).length };
  // A failed import must leave the last valid translation available.
  if (token != null) loadedTranslation = parsed;
  return parsed;
}

async function importTranslation(data, bytes) {
  const { name, token, guides, style, resolution } = data;
  let loaded;
  if (!bytes.length && token != null) {
    if (loadedTranslation?.token !== token || loadedTranslation.name !== name) return { needsFile: true };
    loaded = loadedTranslation;
  } else {
    loaded = await loadTranslation(data, bytes);
  }
  const canvas = canvasOf(1, 1);
  try {
    const context = canvas.getContext("2d");
    const lettering = [];
    // Use the current bubble order, including a translated first bubble omitted
    // from a partial file. Photoshop can supply its final size after fitting.
    let range = data.referenceSize ? bubbleSizeRange(data.referenceSize, resolution) : null;
    for (const spot of guides) {
      const text = loaded.phrases.get(spot.number);
      if (!text) {
        const previous = spot.layoutStyle?.character?.size;
        if (!range && previous > 0) range = bubbleSizeRange(previous * resolution / 72, resolution);
        continue;
      }
      const item = prepareText(context, spot, text, spot.layoutStyle ?? style, resolution, range,
        loaded.weightsByNumber.get(spot.number));
      lettering.push(item);
      range ??= bubbleSizeRange(item.fontSize, resolution);
    }
    return {
      lettering,
      withoutText: guides.length - lettering.length,
      otherLines: loaded.total - lettering.length,
    };
  } finally {
    releaseCanvas(canvas);
  }
}

async function run(action, data, bytes, id) {
  switch (action) {
    case "start-scan":
      return startScan(data.language);
    case "read-tile": {
      const current = scan;
      let last;
      try {
        const value = await readTile(data, bytes, (message, percent) => {
          const rounded = Number.isFinite(percent) ? Math.round(percent) : undefined;
          if (last && last.message === message && last.percent === rounded) return;
          last = { message, percent: rounded };
          reply("progress", { id, ...last });
        });
        if (value.ocrError) current.failed = true;
        return value;
      } catch (error) {
        if (current && current === scan) await stopScan();
        throw error;
      }
    }
    case "end-scan":
      return finishScan();
    case "validate-translation":
      return (await loadTranslation(data, bytes)).phrases.size;
    case "read-translation":
      return importTranslation(data, bytes);
    default:
      throw new Error("Неизвестная операция панели.");
  }
}

async function receive(request) {
  if (request?.channel !== CHANNEL) return;
  const { id, kind } = request;
  try {
    if (kind === "hello") {
      reply("ready");
    } else if (kind === "cancel") {
      if (upload?.id === id) upload = null;
      await stopScan();
    } else if (kind === "begin") {
      const { bytes: length, action, data } = request;
      if (!Number.isSafeInteger(length) || length < 0 || length > 24_000_000) throw new Error("Слишком большой пакет данных.");
      upload = { id, action, data, bytes: new Uint8Array(length), offset: 0 };
    } else if (upload?.id === id && kind === "chunk") {
      const chunk = atob(request.data);
      for (let i = 0; i < chunk.length; i += 1) upload.bytes[upload.offset + i] = chunk.charCodeAt(i);
      upload.offset += chunk.length;
    } else if (upload?.id === id && kind === "run") {
      const current = upload;
      upload = null;
      if (current.offset !== current.bytes.length) throw new Error("Передача в OCR прервалась.");
      const value = await run(current.action, current.data, current.bytes, id);
      reply("result", { id, value: value ?? null });
    }
  } catch (error) {
    if (upload?.id === id) upload = null;
    reply("error", { id, message: error.message || String(error) });
  }
}

if (macWorker) {
  window.ocrRequest = receive;
} else if (localWorker) {
  localWorker.addEventListener("message", event => {
    const message = JSON.parse(event.data);
    if (["hello", "begin", "chunk", "run", "cancel"].includes(message.kind)) receive(message);
  });
} else {
  window.addEventListener("message", event => {
    if (event.source === host) receive(event.data);
  });
}

host.postMessage({ channel: CHANNEL, kind: "ready" });
