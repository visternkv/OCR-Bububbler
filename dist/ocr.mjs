import { assets, canvasOf, loadScript, releaseCanvas } from "./assets.mjs";
import { balloonForInk, containsBalloonInk, findBalloons, inBalloon, lightInkContrast, luminance, mergeBalloons, recoverGappedBalloons, separateBalloons, TRANSLUCENT_BALLOON_ALPHA } from "./balloons.mjs";
import { findCaptionRegions, outlinedCaptionInk } from "./caption-text.mjs";
import { clamp, comparablePunctuation, isDottedPunctuation, limitRect, overlapRatio, padRect, punctuationText, rect, unionRects } from "./model.mjs";
import { findNarrationTracks, findThinOutlineTracks, mergeNarrationTracks, narrationInk, narrationRegions, rimFillMode, slopedNarrationRegions, thinOutlineInk } from "./narration-ocr.mjs";
import { hasFinalPeriod, recognizePunctuation, splitExclamationSuffix } from "./punctuation-ocr.mjs";
import { inkComponents } from "./ink-components.mjs";
import { adaptiveColor, adaptiveTones, colorDifference, flatColorInk, localDarkInk, localInkContrast, marginColors } from "./ink-contrast.mjs";
import { createKoreanOcrReader } from "./korean-ocr.mjs";
import { baselineOffsets, levelLettering } from "./ocr-lettering.mjs";
import { isInnerStroke, strokeHints } from "./ocr-fragments.mjs";
import { italicShear, straightenOcrCrop, unrotateOcrBounds } from "./ocr-deskew.mjs";
import { prepareLightOutline } from "./ocr-outline.mjs";
import { characterCount, hasWrittenText, isSingleDigit, ocrProfile, readingKey, repeatedOrnamentReading } from "./ocr-language.mjs";
import { rankShortHangul } from "./short-hangul.mjs";
import { yieldToBrowser } from "./workload.mjs";

const ocrAssets = new URL("ocr/", assets);
const JOB_TIMEOUT = 40_000;
const HANGUL = /\p{Script=Hangul}/gu;
const SYLLABLE = /[\uac00-\ud7af]/gu;
const area = box => box.width * box.height;

function withDeadline(promise, signal) {
  let timeout;
  let cancel;
  const limit = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new DOMException("Распознавание не ответило вовремя.", "TimeoutError")), JOB_TIMEOUT);
    if (!signal) return;
    cancel = () => reject(signal.reason);
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  return Promise.race([promise, limit]).finally(() => {
    clearTimeout(timeout);
    if (cancel) signal.removeEventListener("abort", cancel);
  });
}

function coreScript() {
  // The test module returns a SIMD vector by splatting one byte.
  const simd = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123,
    3, 2, 1, 0, 10, 8, 1, 6, 0, 65, 0, 253, 15, 11);
  return globalThis.WebAssembly?.validate(simd) ? "tesseract-core-simd-lstm.wasm.js" : "tesseract-core-lstm.wasm.js";
}

async function openWorker(language, logger, signal, workerOptions) {
  signal?.throwIfAborted();
  await withDeadline(loadScript("ocr/tesseract.min.js"), signal);
  const core = coreScript();
  const options = workerOptions ? await withDeadline(workerOptions(language, core), signal) : {
    workerPath: new URL("worker.min.js", ocrAssets).href,
    corePath: new URL(core, ocrAssets).href,
    langPath: ocrAssets.href.replace(/\/$/u, ""),
    cachePath: "babble-ocr-v2",
  };
  signal?.throwIfAborted();
  let rejectStartup;
  const startupError = new Promise((_, reject) => { rejectStartup = reject; });
  const starting = globalThis.Tesseract.createWorker(language, 1, {
    cacheMethod: "write",
    ...options,
    workerBlobURL: false,
    logger,
    errorHandler(error) { rejectStartup(new Error(String(error))); },
  });
  try {
    return await withDeadline(Promise.race([starting, startupError]), signal);
  } catch (error) {
    starting.then(worker => worker.terminate()).catch(() => {});
    throw error;
  }
}

async function recognizeWithWorker(worker, image, options, signal) {
  let fail;
  const crashed = new Promise((_, reject) => { fail = reject; });
  const handleError = event => fail(new Error(event.message || "Распознавание прервалось."));
  worker.worker?.addEventListener?.("error", handleError);
  try {
    signal?.throwIfAborted();
    return await withDeadline(Promise.race([worker.recognize(image, options, { blocks: true, text: true }), crashed]), signal);
  } finally {
    worker.worker?.removeEventListener?.("error", handleError);
  }
}

export function createOcrSession(defaultSignal, language, parallelism = 1, { workerOptions, makeKoreanWorker, emptyLineFallbacks = {} } = {}) {
  const controller = new AbortController();
  const signal = defaultSignal ? AbortSignal.any([defaultSignal, controller.signal]) : controller.signal;
  const count = Number.isSafeInteger(parallelism) && parallelism > 0 ? parallelism : 1;
  const slots = Array.from({ length: count }, () => ({ workers: new Map(), report: null }));
  const available = slots.slice();
  const waiting = [];
  const jobs = new Set();
  const profile = ocrProfile(language);

  function waitForSlot(jobSignal) {
    return new Promise((resolve, reject) => {
      const resume = slot => {
        jobSignal.removeEventListener("abort", cancel);
        resolve(slot);
      };
      const cancel = () => {
        const index = waiting.indexOf(resume);
        if (index >= 0) waiting.splice(index, 1);
        reject(jobSignal.reason);
      };
      waiting.push(resume);
      jobSignal.addEventListener("abort", cancel, { once: true });
    });
  }

  async function read(language, image, options, logger, jobSignal) {
    jobSignal.throwIfAborted();
    // A slot owns a job and its progress until the recognition call has finished.
    const cached = available.findIndex(slot => slot.workers.has(language));
    const slot = available.length ? available.splice(Math.max(0, cached), 1)[0]
      : await waitForSlot(jobSignal);
    const { workers } = slot;
    slot.report = logger;
    try {
      for (let attempt = 0; ; attempt += 1) {
        jobSignal.throwIfAborted();
        let worker = workers.get(language);
        if (!worker) {
          worker = await openWorker(language, event => slot.report?.(event), jobSignal, workerOptions);
          workers.set(language, worker);
        }
        try {
          return await recognizeWithWorker(worker, image, options, jobSignal);
        } catch (error) {
          workers.delete(language);
          await worker.terminate().catch(console.warn);
          jobSignal.throwIfAborted();
          if (attempt || error?.name === "TimeoutError") throw error;
        }
      }
    } finally {
      slot.report = null;
      const resume = waiting.shift();
      if (resume) resume(slot);
      else available.push(slot);
    }
  }

  return {
    signal: defaultSignal,
    profile,
    parallelism: count,
    readKoreanArt: profile.horizontal.startsWith("kor") ? createKoreanOcrReader(signal, makeKoreanWorker) : null,
    recognize(language, image, options, logger, jobSignal = defaultSignal) {
      const combined = jobSignal && jobSignal !== defaultSignal ? AbortSignal.any([signal, jobSignal]) : signal;
      const original = read(language, image, options, logger, combined);
      const fallback = emptyLineFallbacks[language];
      const mode = Number(options?.tessedit_pageseg_mode);
      const job = fallback && (mode === 5 || mode === 7) ? original.then(async result => {
        if (result.data.text?.trim()) return result;
        try {
          const retry = await read(fallback, image, options, logger, combined);
          return retry.data.confidence >= 60 && hasWrittenText(retry.data.text ?? "") ? retry : result;
        } catch (error) {
          combined.throwIfAborted();
          console.warn(error);
          return result;
        }
      }) : original;
      jobs.add(job);
      const forget = () => jobs.delete(job);
      job.then(forget, forget);
      return job;
    },
    async close() {
      controller.abort();
      await Promise.allSettled([...jobs]);
      await Promise.allSettled(slots.flatMap(({ workers }) => {
        const closing = [...workers.values()].map(worker => worker.terminate());
        workers.clear();
        return closing;
      }));
    },
  };
}

function tileOffsets(length, size, overlap) {
  const step = Math.max(1, size - overlap);
  const offsets = [0];
  while (offsets.at(-1) + size < length) {
    offsets.push(Math.min(length - size, offsets.at(-1) + step));
  }
  return offsets;
}

function tiles(source, scale, heightLimit, overlap) {
  const height = Math.min(source.height, Math.floor(heightLimit / scale));
  return tileOffsets(source.height, height, Math.floor(overlap / scale)).map(y => rect(0, y, source.width, height));
}

function detailedTiles(source) {
  const side = Math.ceil(Math.max(640, Math.sqrt(source.width * source.height / 28), Math.max(source.width, source.height) / 25));
  const width = source.width <= side * 1.25 ? source.width : side;
  const height = Math.min(side, source.height);
  const columns = tileOffsets(source.width, width, 120);
  return tileOffsets(source.height, height, 120).flatMap(y => columns.map(x => rect(x, y, width, height)));
}

function insideTile({ x, y, width, height }, crop, page) {
  const right = crop.x + crop.width;
  const bottom = crop.y + crop.height;
  return (crop.x === 0 || x > crop.x + 4) && (right === page.width || x + width < right - 4)
    && (crop.y === 0 || y > crop.y + 4) && (bottom === page.height || y + height < bottom - 4);
}

function pixelRect(box) {
  const x = Math.floor(box.x);
  const y = Math.floor(box.y);
  return rect(x, y, Math.ceil(box.x + box.width) - x, Math.ceil(box.y + box.height) - y);
}

function rasterize(source, box, scale, gutter = 0, opaque = true, stretchX = 1, shear = 0) {
  const contentWidth = Math.ceil(box.width * scale * stretchX);
  const contentHeight = Math.ceil(box.height * scale);
  const canvas = canvasOf(contentWidth + gutter * 2, contentHeight + gutter * 2);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (opaque) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  const middleY = canvas.height / 2;
  if (shear) ctx.transform(1, 0, shear, 1, -shear * middleY, 0);
  ctx.drawImage(source, box.x, box.y, box.width, box.height, gutter, gutter, contentWidth, contentHeight);
  if (shear) ctx.resetTransform();
  return { canvas, ctx, box, gutter, scaleX: contentWidth / box.width, scaleY: contentHeight / box.height,
    preparation: "source", ...(shear && { shear, middleY }) };
}

function alternatingBackdrop({ data, width, height }) {
  const counts = new Map();
  for (const row of [0, 1, height - 2, height - 1]) {
    for (let x = 0; x < width; x += 1) {
      const at = (row * width + x) * 4;
      if (data[at + 3] < 230 || Math.min(data[at], data[at + 1], data[at + 2]) < 156) continue;
      const key = data[at] * 65536 + data[at + 1] * 256 + data[at + 2];
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const [first, second] = [...counts].sort((a, b) => b[1] - a[1]);
  if (!second || first[1] + second[1] < width * 1.12 || second[1] < width * .4) return null;
  const colors = [first, second].map(([key]) => [key >> 16, key >> 8 & 255, key & 255]);
  const brighter = colors[0][1] >= colors[1][1] ? colors[0] : colors[1];
  const darker = brighter === colors[0] ? colors[1] : colors[0];
  const changes = brighter.map((channel, index) => channel - darker[index]);
  const smallest = Math.min(...changes);
  const largest = Math.max(...changes);
  return smallest >= 12 && largest <= 55 && largest - smallest <= 12 ? brighter : null;
}

function trimOutlineBackdrop(image, mask) {
  const { data, width, height } = image;
  const alternate = alternatingBackdrop(image);
  const edges = alternate ? null : marginColors(image, Math.min(3, Math.floor(height / 2)));
  const filtered = new Uint8Array(mask.length);
  const backdrop = [0, 0, 0];
  let total = 0;
  let kept = 0;
  for (let y = 0; y < height; y += 1) {
    const fraction = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (!mask[i]) continue;
      total += 1;
      const at = i * 4;
      const red = data[at];
      const green = data[at + 1];
      const blue = data[at + 2];
      if (alternate) {
        // Keep the bright or saturated fill when the checkerboard shows through a shadow.
        const r = alternate[0] - red;
        const g = alternate[1] - green;
        const b = alternate[2] - blue;
        const darkest = Math.min(r, g, b);
        const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
        if (darkest >= -4 && (Math.max(r, g, b) - darkest <= 12 || chroma <= 60)) continue;
      } else {
        const column = x * 3;
        for (let channel = 0; channel < backdrop.length; channel += 1) {
          backdrop[channel] = edges.top[column + channel] * (1 - fraction) + edges.bottom[column + channel] * fraction;
        }
        if (colorDifference(red, green, blue, backdrop) < 12) continue;
      }
      filtered[i] = 1;
      kept += 1;
    }
  }
  return kept >= total * .73 ? filtered : mask;
}

function narrationCrop(image, pixels, region, trimBackdrop = false) {
  const { box, ctx, gutter, scaleX, scaleY } = image;
  const { width, height, data } = pixels;
  const prepared = new Uint8Array(width * height);
  for (const track of region.tracks.flatMap(item => item.fragments ?? [item])) {
    if (!intersectionArea(track.box, box)) continue;
    const radius = Math.max(3, Math.ceil(track.radius * Math.max(scaleX, scaleY)));
    const pad = (track.vertical ? track.box.width : track.box.height) * .19;
    const startX = Math.max(0, Math.floor((track.box.x - pad - box.x) * scaleX));
    const endX = Math.min(width, Math.ceil((track.box.x + track.box.width + pad - box.x) * scaleX));
    const startY = Math.max(0, Math.floor((track.box.y - pad - box.y) * scaleY));
    const endY = Math.min(height, Math.ceil((track.box.y + track.box.height + pad - box.y) * scaleY));
    const w = endX - startX;
    const h = endY - startY;
    const content = ctx.getImageData(gutter + startX, gutter + startY, w, h);
    const ink = narrationInk(content, radius, track.mode, true, track.inkColor);
    const mask = trimBackdrop && track.mode === "dark-outline-fill" ? trimOutlineBackdrop(content, ink) : ink;
    for (let y = startY; y < endY; y += 1) {
      for (let x = startX; x < endX; x += 1) prepared[y * width + x] |= mask[(y - startY) * w + x - startX];
    }
  }
  for (let i = 0; i < prepared.length; i += 1) {
    const shade = prepared[i] ? 0 : 255;
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = shade;
    data[i * 4 + 3] = 255;
  }
}

function contrastCrop(source, box, region, magnification = null, stretchX = 1, darkOnly = false, {
  shear = 0, gamma = 1, localInk = region?.localInk,
} = {}) {
  const lineHeight = region?.lineHeight ?? Math.min(box.height / 3, box.width / 6);
  const scale = magnification ?? clamp(41 / Math.max(6, lineHeight), 1, Math.min(5, 1350 / Math.max(box.width, box.height)));
  const liftShadows = darkOnly || region?.faintInk;
  const lightInk = Boolean(region?.lightInk);
  const alphaInk = !darkOnly && region?.tracks?.some(track => track.inkColor || track.mode === "alpha" || rimFillMode(track.mode));
  if (alphaInk) box = pixelRect(box);
  const image = rasterize(source, box, scale, 24, !lightInk && !alphaInk, stretchX, shear);
  const { canvas, ctx, gutter, scaleX, scaleY } = image;
  if (!darkOnly && (region?.caption || region?.narration)) {
    const pixels = ctx.getImageData(gutter, gutter, canvas.width - gutter * 2, canvas.height - gutter * 2);
    if (region.narration) narrationCrop(image, pixels, region);
    else {
      const ink = outlinedCaptionInk(pixels, Math.ceil(region.outlineRadius * Math.max(scaleX, scaleY)));
      for (let i = 0; i < ink.length; i += 1) {
        const value = ink[i] ? 0 : 255;
        pixels.data[i * 4] = pixels.data[i * 4 + 1] = pixels.data[i * 4 + 2] = value;
      }
    }
    if (alphaInk) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.putImageData(pixels, gutter, gutter);
    return { ...image, region, preparation: "contrast" };
  }
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = pixels.data;
  const white = luminance(255, 255, 255);
  let light = region ? luminance(...region.color) : white;

  if (!region) {
    const border = [];
    for (let x = gutter; x < canvas.width - gutter; x += 4) {
      for (const y of [gutter, canvas.height - gutter - 1]) {
        const i = (y * canvas.width + x) * 4;
        border.push(luminance(data[i], data[i + 1], data[i + 2]));
      }
    }
    for (let y = gutter + 4; y < canvas.height - gutter - 4; y += 4) {
      for (const x of [gutter, canvas.width - gutter - 1]) {
        const i = (y * canvas.width + x) * 4;
        border.push(luminance(data[i], data[i + 1], data[i + 2]));
      }
    }
    border.sort((a, b) => a - b);
    light = border[Math.floor(border.length / 2)] ?? white;
  }

  const { width, height } = canvas;
  const levels = new Uint32Array(256);
  const contrast = new Uint8Array(width * height);
  const local = localInk ? localInkContrast(pixels, clamp(Math.round(lineHeight * scaleY * .26), 4, 21), {
    minAlpha: lightInk ? TRANSLUCENT_BALLOON_ALPHA : 185, light: lightInk,
  }) : null;
  const useColor = region && !lightInk && !liftShadows;
  const paleBalloon = useColor && !region.narration && light >= 215
    && Math.max(...region.color) - Math.min(...region.color) <= 24;
  const polarity = lightInk || (!region && !liftShadows && light < 127) ? 1 : -1;
  for (let y = gutter; y < height - gutter; y += 1) {
    const row = y * width;
    const sourceY = box.y + (y - gutter) / scaleY;
    const shiftX = shear ? shear * (y - image.middleY) : 0;
    for (let x = gutter; x < width - gutter; x += 1) {
      if (region && !inBalloon(region, box.x + (x - gutter - shiftX) / scaleX, sourceY, 2)) continue;
      const index = row + x;
      const i = index * 4;
      if (lightInk && data[i + 3] < TRANSLUCENT_BALLOON_ALPHA) continue;
      const difference = local ? Math.min(local[index], colorDifference(data[i], data[i + 1], data[i + 2], region.color) * 2)
        : useColor ? colorDifference(data[i], data[i + 1], data[i + 2], region.color)
        : Math.max(0, (luminance(data[i], data[i + 1], data[i + 2]) - light) * polarity);
      // Pale pink/orange glow around dark letters should not become a second stroke.
      const warmGlow = paleBalloon && data[i] >= 224 && data[i + 1] >= 150
        && data[i] - data[i + 1] >= 16 && data[i + 1] >= data[i + 2];
      contrast[index] = Math.round(warmGlow ? Math.min(difference, Math.max(0, light - data[i])) : difference);
      levels[contrast[index]] += 1;
    }
  }

  const floor = local ? 12 : lightInk ? lightInkContrast(light) : liftShadows ? 1 : 10;
  const relevant = levels.reduce((sum, count, level) => sum + (level > floor + 2 ? count : 0), 0);
  let included = 0;
  let high = 255;
  for (let level = 255; level > floor + 2; level -= 1) {
    included += levels[level];
    if (included >= Math.max(1, relevant * .18)) {
      high = level;
      break;
    }
  }
  const gain = 245 / Math.max(liftShadows ? 4 : 14, local ? Math.min(64, high - floor) : high - floor);
  const shade = new Uint8ClampedArray(levels.length);
  for (let i = 0; i < shade.length; i += 1) {
    const strength = clamp((i - floor) * gain, 0, 255);
    shade[i] = white - (gamma === 1 ? strength : white * (strength / white) ** gamma);
  }
  for (let index = 0; index < contrast.length; index += 1) {
    const value = shade[contrast[index]];
    const i = index * 4;
    data[i] = data[i + 1] = data[i + 2] = value;
    if (lightInk) data[i + 3] = 255;
  }
  ctx.putImageData(pixels, 0, 0);
  return { ...image, region, preparation: local ? "local-contrast" : liftShadows ? "dark-contrast" : "contrast" };
}

function normalize(text) {
  return text.normalize("NFC").replace(/[！？，．；：﹗﹖]/gu, mark => mark.normalize("NFKC"))
    // Korean OCR can return the standalone vowel dot as part of a trailing ellipsis.
    .replace(/[。｡]/gu, ".").replace(/⋯/gu, "…").replace(/(?<=[가-힣])(?:\s*[ㆍᆞ·‥…]){2,}(?=\s*[.,!?]?\s*$)/gu, "…")
    .replace(/\s+/gu, " ").replace(/\s+([?!.,…;:])/gu, "$1").trim();
}

function verticalLines(lines) {
  const seen = [];
  const words = lines.flatMap(line => line.words.flatMap(word => {
    // Rotated output can give a word a larger box than its whole column.
    const bbox = {
      x0: Math.max(word.bbox.x0, line.bbox.x0),
      y0: Math.max(word.bbox.y0, line.bbox.y0),
      x1: Math.min(word.bbox.x1, line.bbox.x1),
      y1: Math.min(word.bbox.y1, line.bbox.y1),
    };
    return bbox.x1 > bbox.x0 && bbox.y1 > bbox.y0 ? [{ ...word, bbox, confidence: line.confidence }] : [];
  }));
  const widths = words.filter(word => hasWrittenText(word.text)).map(({ bbox }) => bbox.x1 - bbox.x0).sort((a, b) => a - b);
  const size = widths[Math.floor(widths.length / 2)] ?? 30;
  const mid = ({ bbox }) => (bbox.x0 + bbox.x1) / 2;
  // Tesseract can emit overlapping fragments of the same column. Keep each
  // word once, then assemble columns using word bounds in the original image.
  for (const word of words.sort((a, b) => (a.bbox.y1 - a.bbox.y0) - (b.bbox.y1 - b.bbox.y0))) {
    if (!seen.some(other => other.text === word.text && Math.abs(mid(other) - mid(word)) < size
      && Math.abs(other.bbox.y0 - word.bbox.y0) < size * .48)) seen.push(word);
  }
  const columns = [];
  for (const word of seen.sort((a, b) => b.bbox.x1 - a.bbox.x1)) {
    const column = columns.find(items => Math.abs(mid(items[0]) - mid(word)) < size * .57);
    if (column) column.push(word);
    else columns.push([word]);
  }
  const textColumns = columns.filter(column => column.some(word => hasWrittenText(word.text)));
  return (textColumns.length ? textColumns : columns).map(column => {
    column.sort((a, b) => a.bbox.y0 - b.bbox.y0);
    const bbox = {
      x0: Math.min(...column.map(word => word.bbox.x0)),
      y0: Math.min(...column.map(word => word.bbox.y0)),
      x1: Math.max(...column.map(word => word.bbox.x1)),
      y1: Math.max(...column.map(word => word.bbox.y1)),
    };
    return {
      bbox,
      text: column.map(word => word.text).join("").replace(/([!?])\.$/u, "$1"),
      confidence: Math.min(...column.map(word => word.confidence)),
      words: column,
    };
  });
}

function trusted(line, region) {
  const syllables = line.original.match(SYLLABLE)?.length ?? 0;
  const characters = characterCount(line.original);
  if (region?.vertical && (!line.vertical || characters < 4)) return false;
  if (region?.narration || region?.caption) {
    if (line.shortExclamation && region.tracks?.[0]?.shortExclamation) return true;
    if (syllables >= 2 && syllables >= characters * .70) return line.confidence >= (region.narration ? 72 : 69);
    return characters >= 2 && line.confidence >= (region.narration ? 81 : 79);
  }
  if (syllables >= 2) return line.confidence >= 58;
  if (syllables === 1 && characters === 1) return line.confidence >= 70 && line.original.length <= 8;
  if (characters >= 2) return line.confidence >= 75;
  if (characters === 1) return line.confidence >= (region?.closedContour ? 86 : 92);
  return line.confidence >= 84 && Boolean(punctuationText(line.original));
}

function normalizeArtworkDash(text, ink, region) {
  const tracks = region?.narration ? region.tracks : region?.caption ? region.lines : [];
  const hasDash = /[ㅡ–-]$/u.test(text) && tracks.some(track => track.terminalDash && overlapRatio(track.box ?? track, ink) > .7);
  return hasDash ? text.replace(/\s*[ㅡ–-]$/u, "—") : text;
}

function visibleWordBreaks(line) {
  const alphabet = /[\p{Script=Latin}\p{Script=Cyrillic}\p{N}]/u;
  const minimumGap = (line.bbox.y1 - line.bbox.y0) * .27;
  return (line.words ?? []).filter((word, index, words) => {
    const previous = words[index - 1];
    return previous && alphabet.test(word.text) && alphabet.test(previous.text)
      && word.bbox.x0 - previous.bbox.x1 >= minimumGap;
  }).length;
}

function recognizedWordSize(word, image, vertical) {
  if (!word) return;
  const [start, end] = vertical ? ["x0", "x1"] : ["y0", "y1"];
  const glyphs = word.symbols?.filter(symbol => hasWrittenText(symbol.text) && symbol.bbox).map(symbol => symbol.bbox);
  const bounds = glyphs?.length ? glyphs : [word.bbox];
  const extent = Math.max(...bounds.map(box => box[end])) - Math.min(...bounds.map(box => box[start]));
  const { rotation, scaleX, scaleY } = image;
  const pixelsPerUnit = rotation
    ? Math.hypot((vertical ? rotation.cos : rotation.sin) / scaleX,
      (vertical ? rotation.sin : rotation.cos) / scaleY) / rotation.zoom
    : 1 / (vertical ? scaleX : scaleY);
  const inkHeight = extent * pixelsPerUnit;
  if (Number.isFinite(inkHeight) && inkHeight >= 2) return { inkHeight };
}

async function readImage(session, language, image, psm, logger, signal, { clipWords = false } = {}) {
  const { canvas, box, gutter, scaleX, scaleY, region } = image;
  let png;
  try {
    signal?.throwIfAborted();
    png = await withDeadline(new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob?.size) resolve(blob);
        else reject(new Error("Браузер не смог подготовить фрагмент страницы для распознавания."));
      }, "image/png");
    }), signal);
  } finally {
    releaseCanvas(canvas);
  }
  signal?.throwIfAborted();
  const bytes = await withDeadline(png.arrayBuffer(), signal);
  const output = await session.recognize(language, new Uint8Array(bytes), {
    tessedit_pageseg_mode: String(psm),
    user_defined_dpi: "190",
  }, logger, signal);
  signal?.throwIfAborted();
  const raw = (output.data.blocks ?? []).flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines));
  const lines = [];
  const pageGeometry = bbox => {
    const { x0, x1, y0, y1, samples } = unrotateOcrBounds(bbox, image.rotation);
    const shifts = image.shear ? [image.shear * (y0 - image.middleY), image.shear * (y1 - image.middleY)] : [0, 0];
    const offsets = image.baseline?.subarray(Math.max(0, Math.floor(x0)), Math.ceil(x1));
    const top = y0 + (offsets?.length ? Math.min(...offsets) : 0);
    const bottom = y1 + (offsets?.length ? Math.max(...offsets) : 0);
    const left = x0 - Math.max(...shifts);
    const right = x1 - Math.min(...shifts);
    return {
      ink: rect(box.x + (left - gutter) / scaleX, box.y + (top - gutter) / scaleY, (right - left) / scaleX, (bottom - top) / scaleY),
      footprint: samples?.map(([x, y]) => [box.x + (x - gutter) / scaleX, box.y + (y - gutter) / scaleY]),
    };
  };
  for (const line of psm === 5 ? verticalLines(raw) : raw) {
    let original = normalize(line.text);
    let { ink, footprint } = pageGeometry(line.bbox);
    let firstWord = line.words?.find(word => hasWrittenText(word.text));
    if (clipWords && region && line.words?.length && !containsBalloonInk(region, ink, isDottedPunctuation(original), footprint)) {
      // A nearby detail can be grouped into the same OCR line. Rebuild the line from words inside the balloon.
      const words = line.words.map(word => ({ word, text: normalize(word.text), ...pageGeometry(word.bbox) }));
      const inside = words.filter(word => containsBalloonInk(region, word.ink, isDottedPunctuation(word.text), word.footprint));
      if (!inside.some(word => hasWrittenText(word.text))) continue;
      const dropsInnerWord = words.some(word => !inside.includes(word) && hasWrittenText(word.text)
        && inBalloon(region, word.ink.x + word.ink.width / 2, word.ink.y + word.ink.height / 2));
      if (!dropsInnerWord) {
        original = normalize(inside.map(word => word.text).join(" "));
        ink = unionRects(inside.map(word => word.ink));
        firstWord = inside.find(word => hasWrittenText(word.text))?.word;
        if (footprint) footprint = inside.flatMap(word => word.footprint);
      }
    }
    original = normalizeArtworkDash(original, ink, region);
    if (original && ink.width >= 2 && ink.height >= 2) {
      lines.push({ original, ink, confidence: line.confidence, source: "ocr", vertical: psm === 5,
        wordBreaks: psm === 5 ? 0 : visibleWordBreaks(line), preparation: image.preparation,
        firstWordSize: recognizedWordSize(firstWord, image, psm === 5),
        ...(footprint && { footprint, textSlope: image.rotation.slope }) });
    }
  }
  return lines;
}

function lineQuality(line) {
  const hangul = line.original.match(HANGUL)?.length ?? 0;
  const characters = characterCount(line.original);
  const punctuation = line.original.match(/[.!?…]/gu)?.length ?? 0;
  return line.confidence + Math.min(24, characters * 2.4) + Math.min(8, hangul) + Math.min(5, punctuation * 3)
    + Math.min(24, (line.wordBreaks ?? 0) * 8);
}

function sameLine(a, b) {
  if (Boolean(a.vertical) !== Boolean(b.vertical)) return false;
  const vertical = a.vertical;
  const mid = ink => vertical ? ink.x + ink.width / 2 : ink.y + ink.height / 2;
  const thickness = ink => vertical ? ink.width : ink.height;
  return overlapRatio(a.ink, b.ink) > .64
    && Math.abs(mid(a.ink) - mid(b.ink)) < Math.max(thickness(a.ink), thickness(b.ink)) * .47;
}

const ambiguousKorean = /[=|\p{Script=Latin}\p{Script=Cyrillic}]/u;

function needsKoreanReread(line) {
  const syllables = line.original.match(SYLLABLE)?.length ?? 0;
  const strayStroke = /[=|]/u.test(line.original) && !/\p{N}/u.test(line.original);
  return syllables >= 3 && syllables >= characterCount(line.original) * .67
    && (strayStroke || line.confidence < 92 && ambiguousKorean.test(line.original));
}

function koreanCorrection(line, readings) {
  const stable = line.original.match(SYLLABLE) ?? [];
  return readings.find(candidate => {
    if (candidate.confidence < Math.max(80, line.confidence - 8) || ambiguousKorean.test(candidate.original)
      || !sameLine(line, candidate)) return false;
    const syllables = candidate.original.match(SYLLABLE) ?? [];
    if (syllables.length <= stable.length) return false;
    // Keep the syllables the multilingual pass could already read.
    let found = 0;
    for (const syllable of syllables) if (syllable === stable[found]) found += 1;
    return found === stable.length;
  });
}

function mergeLines(existing, additions) {
  for (const line of additions) {
    const matches = existing.filter(other => sameLine(line, other));
    const best = matches.reduce((current, old) => lineQuality(old) > lineQuality(current) ? old : current, line);
    for (const match of matches) existing.splice(existing.indexOf(match), 1);
    existing.push(best);
  }
}

function regionFocus(source, region) {
  const size = Math.max(4, region.lineHeight * (region.caption || region.narration ? .42 : .25));
  return padRect(region.ink, size, size, source.width, source.height);
}

function separatedTracks(region) {
  const tracks = region.lines.filter(track => track.width >= track.height * 1.35);
  return tracks.some((track, index) => {
    const next = tracks[index + 1];
    return next && next.y - (track.y + track.height) > Math.max(track.height, next.height) * 1.3;
  });
}

export function sortText(lines) {
  return [...lines].sort((a, b) => {
    if (a.vertical && b.vertical) return b.ink.x - a.ink.x || a.ink.y - b.ink.y;
    return a.ink.y - b.ink.y || a.ink.x - b.ink.x;
  });
}

function likelyVertical(region) {
  return region.vertical || (!region.caption && !region.narration && region.ink.height > region.ink.width * 2.15
    && region.body.height > region.body.width * 1.18 && !separatedTracks(region));
}

function coveredByLayer(ink, layers) {
  return layers.some(layer => intersectionArea(ink, layer.ink) >= area(ink) * .67);
}

function scanPunctuation(source, box, balloon = null, fromLayer = false) {
  if (box.width > 440 || box.height > 154 || box.width < 2 || box.height < 2) return null;
  // Fractional OCR or selection coordinates must not resample a small glyph.
  const pixels = pixelRect(box);
  const crop = padRect(pixels, 2, 2, source.width, source.height);
  const lightInk = Boolean(balloon?.lightInk);
  const { canvas, ctx } = rasterize(source, crop, 1, 0, !lightInk);
  try {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const centered = balloon ? Math.abs(box.x + box.width / 2 - balloon.body.x - balloon.body.width / 2) <= balloon.body.width * .30
      && Math.abs(box.y + box.height / 2 - balloon.body.y - balloon.body.height / 2) <= balloon.body.height * .34
      : fromLayer || (box.width <= 96 && box.height <= 72);
    if (lightInk) {
      const shade = luminance(...balloon.color);
      const floor = lightInkContrast(shade);
      const { data, width } = image;
      for (let index = 0; index < data.length; index += 4) {
        const pixel = index / 4;
        const keep = data[index + 3] >= TRANSLUCENT_BALLOON_ALPHA
          && luminance(data[index], data[index + 1], data[index + 2]) - shade >= floor
          && inBalloon(balloon, crop.x + pixel % width, crop.y + Math.floor(pixel / width), 1);
        data[index] = data[index + 1] = data[index + 2] = 0;
        data[index + 3] = keep ? 255 : 0;
      }
    }
    const mark = recognizePunctuation(image, lightInk ? 255 : balloon?.color, centered);
    if (!mark) return null;
    const { x, y, width, height } = mark.box;
    const ink = rect(crop.x + x, crop.y + y, width, height);
    return { original: mark.text, ink, balloon, confidence: 98, source: "ocr", vertical: false };
  } finally {
    releaseCanvas(canvas);
  }
}

function punctuationFitsBalloon(mark, region = mark.balloon) {
  return !isDottedPunctuation(mark.original) || containsBalloonInk(region, mark.ink, true);
}

async function readShortKorean(source, region, readings, read, selection) {
  const compact = region?.tracks?.[0]?.shortExclamation;
  if ((!compact && !region?.closedContour) || region.vertical || region.lines.length > 2 || Math.min(...region.color) < 210) return null;
  const box = pixelRect(region.ink);
  if (box.height < 10 || box.height > 100 || box.width < box.height * .8 || box.width > box.height * 3.35
    || selection && intersectionArea(selection, box) < area(box) * .96) return null;

  const covering = readings.filter(line => line.confidence >= 85 && coversHorizontalTrack(line, box));
  const syllable = text => /^([\uac00-\ud7a3])[\s!|/\\Il1.…⋯·ㆍ‥ᆞ]*$/u.exec(text)?.[1];
  if (covering.some(line => !syllable(line.original) && hasWrittenText(line.original))) return null;
  const { canvas, ctx } = rasterize(source, box, 1);
  let suffix;
  let ellipsis;
  let ranks;
  try {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    suffix = splitExclamationSuffix(image, region.color);
    if (!suffix) return null;
    ellipsis = suffix.original.startsWith("…");
    if (!ellipsis && (compact || region.lines.length !== 1 || box.width > box.height * 2.65)) return null;
    ranks = rankShortHangul(image, suffix.glyph, region.color, { measureVowel: ellipsis });
  } finally {
    releaseCanvas(canvas);
  }
  if (!ranks.length || ranks[0].score < .77) return null;

  const onPage = bounds => rect(box.x + bounds.x, box.y + bounds.y, bounds.width, bounds.height);
  const glyph = onPage(suffix.glyph);
  const zoom = clamp(56 / glyph.height, 1.4, 4);
  const isolated = await read(contrastCrop(source, glyph, region, zoom, 1.12, true, { shear: .14 }), 10);
  const syllableIndex = letter => letter.charCodeAt(0) - 0xac00;
  const stem = letter => Math.floor(syllableIndex(letter) / 28);
  const shortReadings = lines => lines.flatMap(line => {
    const letter = syllable(line.original);
    return letter ? [{ letter, confidence: line.confidence }] : [];
  });
  const short = shortReadings([...readings, ...isolated]);
  if (ellipsis) {
    const scale = clamp(37 / glyph.height, .8, 2);
    const native = await read(rasterize(source, glyph, scale, 24), 10);
    short.push(...shortReadings(native));
  }
  const topCandidates = ranks.filter(candidate => candidate.score >= ranks[0].score - .038);
  if (ranks[0].score < .90) {
    const focus = regionFocus(source, region);
    for (const scale of [1, zoom]) {
      if (short.some(line => line.confidence >= 64 && topCandidates.some(candidate => stem(candidate.letter) === stem(line.letter)))) break;
      const retry = await read(contrastCrop(source, focus, region, scale, 1, true), 7);
      short.push(...shortReadings(retry));
    }
  }
  const scored = ranks.map(candidate => {
    const evidence = short.reduce((bonus, reading) => {
      const weight = clamp(reading.confidence / 84, .48, 1);
      if (reading.letter === candidate.letter) return Math.max(bonus, .046 * weight);
      if (stem(reading.letter) === stem(candidate.letter)) return Math.max(bonus, .027 * weight);
      const plain = syllableIndex(reading.letter);
      const matched = syllableIndex(candidate.letter);
      // OCR can miss or duplicate the crossbar of the vowel in a single syllable.
      if (candidate.vowelMatch && candidate.finalMatch && Math.floor(plain / 588) === Math.floor(matched / 588)
        && plain % 28 === matched % 28) return Math.max(bonus, .036 * weight);
      // A reading may confuse the single and doubled initial of the same syllable.
      if (candidate.finalMatch && plain % 588 === matched % 588
        && Math.abs(Math.floor(plain / 588) - Math.floor(matched / 588)) === 1) return Math.max(bonus, .023 * weight);
      return bonus;
    }, 0);
    return { ...candidate, evidence, total: candidate.score + evidence + (candidate.finalMatch ? .04 : 0)
      + (candidate.vowelMatch ? .055 : 0) };
  }).sort((a, b) => b.total - a.total);
  const [best, next] = scored;
  const certain = covering.find(line => syllable(line.original) && line.confidence >= 90
    && (ellipsis ? /(?:…|\.{3})!+$/u : /!$/u).test(line.original));
  const margin = best.total - next.total;
  const repeatedStem = short.filter(line => line.confidence >= 60 && stem(line.letter) === stem(best.letter)).length >= 2;
  const finalMargin = best.evidence >= .025 || repeatedStem ? .002 : .007;
  const confident = best.total >= .81 && (
    best.evidence >= .023 && margin >= .014
    || best.finalMatch && best.total >= .89 && best.evidence >= .010 && margin >= finalMargin
    || best.vowelMatch && best.finalMatch && best.score >= .885 && margin >= .006
    || best.score >= .90 && margin >= .014
    || best.total >= .85 && margin >= .028
  );
  const letter = certain ? syllable(certain.original) : confident ? best.letter : null;
  if (!letter) return null;
  return { original: letter + suffix.original, ink: onPage(suffix.ink), balloon: region, confidence: 90, source: "ocr",
    vertical: false, firstWordSize: { inkHeight: glyph.height }, ...(compact && { shortExclamation: true }) };
}

function restoreTrailingPunctuation(source, line, selection) {
  const { balloon, ink } = line;
  if (!line.vertical && /^[가-힣]{2}$/u.test(line.original) && ink.height <= 160 && ink.width <= 420) {
    const area = padRect(ink, ink.height * .25, ink.height * .1, source.width, source.height);
    const crop = pixelRect(selection ? intersectionBox(area, selection) : area);
    const { canvas, ctx } = rasterize(source, crop, 1);
    try {
      if (hasFinalPeriod(ctx.getImageData(0, 0, canvas.width, canvas.height))) {
        return { ...line, original: line.original + "." };
      }
    } finally {
      releaseCanvas(canvas);
    }
  }
  const checkedArtwork = balloon?.narration && line.confidence >= 86 && /(?:\.{3}|…|[!?])$/u.test(line.original);
  if (line.vertical || (!balloon?.closedContour && !checkedArtwork) || (line.original.match(SYLLABLE)?.length ?? 0) < 2) return line;
  const track = balloon.lines.find(track => sameLine(line, { ink: track }));
  if (!track) return line;
  const end = ink.x + ink.width;
  const left = Math.ceil(end) + 2;
  const right = Math.min(balloon.bounds.x + balloon.bounds.width - 2, end + ink.height * .94);
  const width = Math.floor(right) - left;
  if (width < 2) return line;
  const edge = rect(left, Math.min(ink.y, track.y), width, Math.max(ink.y + ink.height, track.y + track.height) - Math.min(ink.y, track.y));
  const mark = scanPunctuation(source, selection ? intersectionBox(edge, selection) : edge, balloon);
  if (!mark || mark.ink.x < end || !/^[.!?]+$/u.test(mark.original) || !containsBalloonInk(balloon, mark.ink, isDottedPunctuation(mark.original))
    || (selection && intersectionArea(selection, mark.ink) < area(mark.ink) * .96)) return line;
  return { ...line, original: line.original + mark.original, ink: unionRects([ink, mark.ink]) };
}

function strokeBounds(marks, width, height, line, fromLayer, region) {
  const columns = new Uint16Array(width);
  const rows = new Uint16Array(height);
  let marked = 0;
  for (let i = 0; i < marks.length; i += 1) {
    if (!marks[i]) continue;
    columns[i % width] += 1;
    rows[Math.floor(i / width)] += 1;
    marked += 1;
  }
  if (marked < 7) return null;
  // Photoshop's layer rectangle can include extra padding around the characters.
  const left = fromLayer ? columns.findIndex(Boolean) : 0;
  const right = fromLayer ? columns.findLastIndex(Boolean) + 1 : width;
  const top = fromLayer ? rows.findIndex(Boolean) : 0;
  const bottom = fromLayer ? rows.findLastIndex(Boolean) + 1 : height;
  const visibleWidth = right - left;
  const visibleHeight = bottom - top;
  const characters = characterCount(line.original);
  const density = marked / (visibleWidth * visibleHeight);
  const present = (counts, span) => counts.filter(Boolean).length / span;
  if (density < (fromLayer ? .055 : .07) || density > (characters === 1 && region?.closedContour ? .96 : .84)
    || present(columns, visibleWidth) < .34 || present(rows, visibleHeight) < .42) return null;

  // A smooth panel edge or decoration can also pass the contrast test.
  const tracks = Math.max(1, line.original.trim().split(/\n+/u).length);
  const letterSize = (line.vertical ? visibleWidth : visibleHeight) / tracks;
  const strokes = inkComponents(marks, width, height).filter(part => {
    const height = line.vertical ? part.w : part.h;
    const width = line.vertical ? part.h : part.w;
    return height >= Math.max(2, letterSize * .19) && width <= letterSize * 1.85 && part.pixels >= Math.max(3, letterSize * .31);
  });
  if (strokes.length < Math.min(8, Math.max(1, Math.ceil(characters * (region || fromLayer ? .36 : .49))))) return null;
  return rect(left, top, visibleWidth, visibleHeight);
}

export function visibleTextInk(source, line, region = null) {
  const ink = limitRect(line.ink, source.width, source.height);
  const fromLayer = line.source === "layer";
  if (region?.caption || region?.narration) {
    if (!hasWrittenText(line.original)) return null;
    const tracks = region.lines.filter(track => intersectionArea(ink, track) >= area(track) * (fromLayer ? .73 : .55));
    if (!tracks.length) return null;
    const traced = unionRects(tracks);
    if (fromLayer) return intersectionArea(ink, traced) >= area(ink) * .24 ? traced : null;
    return intersectionArea(ink, traced) >= area(ink) * .60 ? ink : null;
  }
  const punctuation = punctuationText(line.original);
  if (punctuation) {
    if (isDottedPunctuation(punctuation) && !region?.closedContour) return null;
    const mark = scanPunctuation(source, ink, region, fromLayer);
    return mark && punctuationFitsBalloon(mark) && comparablePunctuation(mark.original) === comparablePunctuation(punctuation) ? mark.ink : null;
  }
  if (!hasWrittenText(line.original) || ink.width < 3 || ink.height < 3) return null;
  if (region && intersectionArea(region.ink, ink) < area(ink) * .48) return null;

  const padding = Math.max(3, Math.min(ink.width, ink.height) * .19);
  const crop = padRect(ink, padding, padding, source.width, source.height);
  const lightInk = Boolean(region?.lightInk);
  const scale = Math.min(1, 360 / Math.max(crop.width, crop.height));
  const { canvas, ctx, scaleX, scaleY } = rasterize(source, crop, scale, 0, !lightInk);
  const { width, height } = canvas;
  const pixels = ctx.getImageData(0, 0, width, height);
  const { data } = pixels;
  releaseCanvas(canvas);
  const x0 = Math.max(0, Math.floor((ink.x - crop.x) * scaleX));
  const y0 = Math.max(0, Math.floor((ink.y - crop.y) * scaleY));
  const x1 = Math.min(width, Math.ceil((ink.x + ink.width - crop.x) * scaleX));
  const y1 = Math.min(height, Math.ceil((ink.y + ink.height - crop.y) * scaleY));
  const value = (x, y) => {
    const i = (y * width + x) * 4;
    return luminance(data[i], data[i + 1], data[i + 2]);
  };
  const border = [];
  if (!region) {
    for (let x = 0; x < width; x += 2) border.push(value(x, 0), value(x, height - 1));
    for (let y = 1; y < height - 1; y += 2) border.push(value(0, y), value(width - 1, y));
    border.sort((a, b) => a - b);
  }
  const background = region ? luminance(...region.color) : border[Math.floor(border.length / 2)];
  const spread = region ? 0 : border[Math.floor(border.length * .8)] - border[Math.floor(border.length * .2)];
  const threshold = lightInk ? lightInkContrast(background) : Math.max(23, spread * .72);
  const inkWidth = x1 - x0;
  const inkHeight = y1 - y0;
  const marks = new Uint8Array(inkWidth * inkHeight);
  let dark = 0;
  let light = 0;
  let colored = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const diff = value(x, y) - background;
      const i = (y * width + x) * 4;
      if (lightInk && data[i + 3] < TRANSLUCENT_BALLOON_ALPHA) continue;
      let mark = 0;
      if (diff >= threshold) { light += 1; mark = 2; }
      else if (!lightInk && diff <= -threshold) { dark += 1; mark = 1; }
      else if (!lightInk && region && colorDifference(data[i], data[i + 1], data[i + 2], region.color) >= threshold) {
        colored += 1;
        mark = 3;
      }
      marks[(y - y0) * inkWidth + x - x0] = mark;
    }
  }
  const marked = dark + light;
  const polarity = dark >= light ? 1 : 2;
  const verify = mask => strokeBounds(mask, inkWidth, inkHeight, line, fromLayer, region);
  let bounds = Math.max(dark, light) >= marked * .72 || colored >= marked * .55
    ? verify(marks.map(mark => Number(mark === polarity || mark === 3))) : null;
  if (!bounds && (fromLayer || (line.confidence ?? 90) >= 78)) {
    const letterSize = line.vertical ? inkWidth : inkHeight;
    const radius = clamp(Math.round(letterSize * .55), 4, 20);
    const cropMask = mask => {
      const slice = new Uint8Array(marks.length);
      for (let y = y0; y < y1; y += 1) slice.set(mask.subarray(y * width + x0, y * width + x1), (y - y0) * inkWidth);
      return slice;
    };
    if (!lightInk) {
      const { dark, light } = adaptiveTones(pixels, radius);
      bounds = verify(cropMask(dark)) ?? verify(cropMask(light)) ?? verify(cropMask(adaptiveColor(pixels, radius)))
        ?? verify(cropMask(localDarkInk(pixels, radius)));
    }
    if (!bounds && (lightInk || region?.localInk)) {
      const local = localInkContrast(pixels, clamp(Math.round(letterSize * .26), 3, 16), {
        minAlpha: lightInk ? TRANSLUCENT_BALLOON_ALPHA : 185, light: lightInk,
      });
      bounds = verify(cropMask(local.map(value => Number(value >= 17))));
    }
  }
  if (!bounds) return null;
  return fromLayer ? rect(crop.x + (x0 + bounds.x) / scaleX, crop.y + (y0 + bounds.y) / scaleY,
    bounds.width / scaleX, bounds.height / scaleY) : ink;
}

async function readHorizontalTrack(readHorizontal, source, region, track, accept, reliable, selection = null) {
  const vertical = Math.max(5, track.height * .28);
  const horizontal = Math.max(7, track.height * .42);
  const search = padRect(track, horizontal, vertical, source.width, source.height);
  const crop = selection ? intersectionBox(search, selection) : search;
  if (crop.width < 4 || crop.height < 4) return [];
  const zoom = clamp(46 / Math.max(6, track.height), 1, Math.min(5.5, 1180 / Math.max(crop.width, crop.height)));
  const localRegion = region.narration ? { ...region, tracks: region.tracks.filter(item => item.box === track) } : region;
  const aligned = line => overlapRatio(track, line.ink) >= .65 && accept(line);
  const hasStrongReading = line => line.confidence >= 84 && characterCount(line.original) >= 2;
  const first = (await readHorizontal(straightenOcrCrop(contrastCrop(source, crop, localRegion, zoom)), 7)).filter(aligned);
  if (first.length && (reliable || first.some(hasStrongReading))) return first;

  const retry = contrastCrop(source, crop, localRegion, zoom, 1, false, { localInk: Boolean(region.lightInk && !region.localInk) });
  // The original pass keeps its normal geometry. Only level uncertain
  // horizontal rows, never a column or a paragraph spanning several rows.
  if (!region.vertical && region.closedContour && track.width > track.height * 2.2) {
    const { canvas, ctx } = retry;
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const offsets = baselineOffsets(pixels);
    if (offsets) {
      levelLettering(pixels, offsets);
      ctx.putImageData(pixels, 0, 0);
      retry.baseline = offsets;
    }
  }
  const second = (await readHorizontal(retry, 13)).filter(aligned);
  const agree = (line, other) => hasWrittenText(line.original) && readingKey(line.original) === readingKey(other.original) && sameLine(line, other);
  const corroborated = [...first, ...second].filter(line => hasStrongReading(line)
    || (first.includes(line) ? second : first).some(other => agree(line, other)));
  if (!corroborated.length && region.narration) {
    const alternative = (await readHorizontal({ ...rasterize(source, crop, zoom, 24), region }, 7)).filter(aligned);
    return alternative.filter(line => hasStrongReading(line) || [...first, ...second].some(other => agree(line, other)));
  }
  if (corroborated.length || !separatedTracks(region) || track.width > track.height * 3.1) return corroborated;

  // Narrow type in separate horizontal tracks can become indistinct after the PSD is flattened.
  const widened = (await readHorizontal(contrastCrop(source, crop, region, zoom, 1.35), 7)).filter(aligned);
  if (widened.some(hasStrongReading)) return widened.filter(hasStrongReading);
  const rechecked = (await readHorizontal(contrastCrop(source, crop, region, zoom, 1.95), 7)).filter(aligned);
  return rechecked.filter(line => hasStrongReading(line) || (line.confidence >= 78
    && widened.some(other => other.confidence >= 78 && agree(line, other))));
}

function confirmedNarration(region, recognized) {
  const matched = region.lines.flatMap(track => {
    const center = box => region.vertical ? box.x + box.width / 2 : box.y + box.height / 2;
    const thickness = region.vertical ? track.width : track.height;
    const line = recognized.find(item => item.balloon === region && item.confidence >= 86
      && intersectionArea(track, item.ink) >= area(track) * .55
      && Math.abs(center(track) - center(item.ink)) <= thickness * .36);
    return line ? [line] : [];
  });
  const distinct = [...new Set(matched)];
  const count = line => characterCount(line.original);
  if (distinct.length >= 2 && distinct.reduce((sum, line) => sum + count(line), 0) >= 6) return true;
  return distinct.some(line => region.vertical && line.vertical && count(line) >= 5 || count(line) >= 9
    || count(line) >= 6 && /[.!?…—。！？]$/u.test(line.original));
}

function hasDarkInkOnLightArt(region) {
  return region?.narration && region.tracks.some(track => track.shade >= 155 && track.mode.endsWith("dark"));
}

function coversHorizontalTrack(line, track) {
  const covered = intersectionBox(track, line.ink);
  return covered.width >= track.width * .76 && covered.height >= track.height * .58
    && Math.abs(line.ink.y + line.ink.height / 2 - track.y - track.height / 2) <= track.height * .38;
}

const hasDistinctFill = track => rimFillMode(track?.mode) || track?.mode === "core-light";

function shortArtworkLine(line, region) {
  return (line.original.match(SYLLABLE)?.length ?? 0) >= 2 && region.tracks?.some(track =>
    hasDistinctFill(track) && coversHorizontalTrack(line, track.box));
}

function splitCrowdedBalloonLines(source, region) {
  const box = pixelRect(region.ink);
  const minimum = clamp(Math.round(box.width * .07), 15, 22);
  if (region.lines.length !== 1 || box.height < minimum * 2 || box.height > 360) return region.lines;
  const lightInk = Boolean(region.lightInk);
  const { canvas, ctx } = rasterize(source, box, 1, 0, !lightInk);
  const { width, height, data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  releaseCanvas(canvas);
  const counts = new Uint16Array(height);
  const left = new Int16Array(height).fill(width);
  const right = new Int16Array(height).fill(-1);
  const background = luminance(...region.color);
  const polarity = lightInk ? 1 : -1;
  const threshold = lightInk ? lightInkContrast(background) : 12;
  const minAlpha = lightInk ? TRANSLUCENT_BALLOON_ALPHA : 185;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < minAlpha || (luminance(data[i], data[i + 1], data[i + 2]) - background) * polarity < threshold) continue;
      counts[y] += 1;
      left[y] = Math.min(left[y], x);
      right[y] = x;
    }
  }
  const smooth = Array.from(counts, (count, y) => (counts[y - 1] ?? 0) / 4 + count / 2 + (counts[y + 1] ?? 0) / 4);
  const valleys = [];
  const search = minimum + 4;
  for (let y = minimum; y <= height - minimum; y += 1) {
    if (smooth[y] > Math.min(...smooth.slice(y - 2, y + 3))) continue;
    const peak = Math.min(Math.max(...smooth.slice(Math.max(0, y - search), y)),
      Math.max(...smooth.slice(y + 1, y + search + 1)));
    if (peak >= 9 && smooth[y] <= peak * .46) valleys.push({ y, score: smooth[y] / peak });
  }
  const breaks = [0, height];
  for (const { y } of valleys.sort((a, b) => a.score - b.score)) {
    if (breaks.every(other => Math.abs(other - y) >= minimum)) breaks.push(y);
  }
  if (breaks.length < 3 || breaks.length > 10) return region.lines;
  breaks.sort((a, b) => a - b);
  const tracks = [];
  for (let i = 1; i < breaks.length; i += 1) {
    let top = breaks[i - 1];
    let bottom = breaks[i];
    while (top < bottom && counts[top] < 2) top += 1;
    while (bottom > top && counts[bottom - 1] < 2) bottom -= 1;
    const x0 = Math.min(...left.slice(top, bottom));
    const x1 = Math.max(...right.slice(top, bottom));
    if (bottom - top < 9 || x1 - x0 + 1 < (bottom - top) * 1.2) return region.lines;
    tracks.push(rect(box.x + x0, box.y + top, x1 - x0 + 1, bottom - top));
  }
  return tracks;
}

async function refineKoreanBalloon(source, region, previous, read, accept, selection = null) {
  const tracks = splitCrowdedBalloonLines(source, region);
  const syllables = line => line.original.match(SYLLABLE)?.length ?? 0;
  const korean = line => syllables(line) >= 2 && syllables(line) >= characterCount(line.original) * .84;
  const result = [...previous];
  if (!previous.some(line => syllables(line) >= 2) && previous.some(line => line.confidence >= 89 && characterCount(line.original) >= 4)) return result;
  const minimumConfidence = previous.filter(korean).length >= 2 ? 66 : 76;
  for (const track of tracks) {
    if (track.height < 10 || track.width < track.height * 1.25 || selection && intersectionArea(track, selection) < area(track) * .9) continue;
    const inside = line => {
      const middle = line.ink.y + line.ink.height / 2;
      return middle >= track.y && middle < track.y + track.height && overlapRatio(track, line.ink) >= .6;
    };
    const known = result.filter(inside);
    if (known.some(line => korean(line) && line.confidence >= (region.localInk ? 96 : 91) && coversHorizontalTrack(line, track))) continue;
    const paddingX = Math.max(6, track.height * (region.localInk ? .30 : .25));
    const paddingY = tracks === region.lines ? Math.max(3, track.height * .12) : 0;
    const crop = padRect(track, paddingX, paddingY, source.width, source.height);
    const box = selection ? intersectionBox(crop, selection) : crop;
    const zoom = Math.min(3, 1300 / Math.max(box.width * 1.18, box.height), Math.max(2, 51 / track.height));
    const attempts = [];
    const smaller = Math.min(zoom, 1.55);
    const prepare = (scale, stretch, adjustments) => contrastCrop(source, box, region, scale, stretch, true, adjustments);
    const upright = prepare(region.localInk ? Math.min(3, 1200 / box.width, 56 / track.height) : 1, 1);
    const shear = italicShear(upright);
    const readTrack = async image => image ? (await read(image, 7)).filter(line =>
      korean(line) && coversHorizontalTrack(line, track) && accept(line)) : [];
    const variants = [
      () => upright,
      ...(region.localInk ? [() => prepare(1.4, 1.2, { shear: shear || .16 })] : []),
      ...(region.localInk || region.lightInk ? [() => gradientTextCrop(source, box, track.height, "color-contrast", region)] : []),
      () => prepare(zoom, 1.18),
      () => prepare(smaller, 1, { shear: .17 }),
      () => prepare(smaller, 1, { gamma: .56 }),
    ];
    for (const [index, make] of variants.entries()) {
      attempts.push(...await readTrack(make()));
      if ((!region.localInk || index > 0) && attempts.some(line => line.confidence >= 92 || index === 1 && line.confidence >= 87)) break;
    }
    let best = attempts.sort((a, b) => lineQuality(b) - lineQuality(a))
      .find(line => line.confidence >= minimumConfidence || line.confidence >= 62 && attempts.some(other =>
        other !== line && readingKey(other.original) === readingKey(line.original)));
    if (shear && (!best || best.confidence < 94)) {
      const wider = padRect(box, Math.ceil(track.height * .16), 0, source.width, source.height);
      const italicBox = selection ? intersectionBox(wider, selection) : wider;
      const straight = await readTrack(contrastCrop(source, italicBox, region, zoom, 1, true, { shear }));
      const ending = line => /[.!?…]+$/u.exec(line.original)?.[0];
      const preferred = straight.find(line => line.confidence >= 80
        && (!best || lineQuality(line) >= lineQuality(best) + 3 && (!ending(best) || ending(line))));
      if (preferred) best = preferred;
    }
    if (!best || known.some(line => korean(line) && coversHorizontalTrack(line, track) && lineQuality(line) > lineQuality(best))) continue;
    for (const line of known) result.splice(result.indexOf(line), 1);
    result.push(best);
  }
  return result;
}

function gradientTextCrop(source, box, lineHeight, channel, region = null) {
  const darkInk = channel === "dark-luminance";
  const combined = channel === "color-contrast";
  const stretch = darkInk ? 1 : 1.35;
  const scale = Math.min(4, 1180 / (box.width * stretch), Math.max(1, 68 / lineHeight));
  const image = rasterize(source, box, scale, 24, !region?.lightInk, stretch);
  const { ctx, canvas, gutter, scaleY } = image;
  const pixels = ctx.getImageData(gutter, gutter, canvas.width - 2 * gutter, canvas.height - 2 * gutter);
  const { width, height, data } = pixels;
  if (height < 2) {
    releaseCanvas(canvas);
    return null;
  }
  const ink = new Float32Array(width * height);
  const levels = new Uint32Array(256);
  const edge = Math.min(Math.floor(height / 2), Math.max(1, Math.round(4 * scaleY)));
  const { top, bottom } = marginColors(pixels, edge);
  function residual(red, green, blue) {
    if (channel === "color") return green - blue;
    if (channel === "chroma-distance" || combined) {
      const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
      if (!combined) return chroma;
      const tone = luminance(red, green, blue);
      return Math.max(region?.lightInk ? tone : Math.abs(tone), chroma * .58);
    }
    return (darkInk ? -1 : 1) * luminance(red, green, blue);
  }
  // Estimate the local backdrop from the margins above and below each column.
  for (let y = 0; y < height; y += 1) {
    const fraction = y / (height - 1);
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const at = index * 4;
      if (region?.lightInk && data[at + 3] < TRANSLUCENT_BALLOON_ALPHA) continue;
      const c = x * 3;
      const red = data[at] - (top[c] * (1 - fraction) + bottom[c] * fraction);
      const green = data[at + 1] - (top[c + 1] * (1 - fraction) + bottom[c + 1] * fraction);
      const blue = data[at + 2] - (top[c + 2] * (1 - fraction) + bottom[c + 2] * fraction);
      ink[index] = clamp(residual(red, green, blue), 0, 255);
      levels[Math.round(ink[index])] += 1;
    }
  }
  const floor = combined ? 11 : 6;
  let high = 255;
  let seen = 0;
  for (; high > floor; high -= 1) {
    seen += levels[high];
    if (seen >= ink.length * .04) break;
  }
  if (high < floor + 5) {
    releaseCanvas(canvas);
    return null;
  }
  const gain = 255 / (combined ? Math.max(20, Math.min(74, high - floor)) : high - floor);
  for (let i = 0; i < ink.length; i += 1) {
    const shade = 255 - clamp((ink[i] - floor) * gain, 0, 255);
    const at = i * 4;
    data[at] = data[at + 1] = data[at + 2] = shade;
    data[at + 3] = 255;
  }
  if (region?.lightInk) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.putImageData(pixels, gutter, gutter);
  return { ...image, preparation: "gradient:" + channel };
}

function oppositeArtworkPolarity(track) {
  if (track?.shade < 115 && track.mode.endsWith("dark")) return "soft-light";
  if (track?.shade > 165 && track.mode.endsWith("light")) return "soft-dark";
  return null;
}

function lightArtworkTrack(track) {
  return track?.shade < 124 && track.mode.endsWith("light") && track.toneSupport >= 24;
}

function lightArtworkCrops(source, track) {
  const box = padRect(track, Math.max(6, track.height * .30), Math.max(3, track.height * .12), source.width, source.height);
  const scale = Math.min(3, 1200 / box.width, 56 / track.height);
  const image = contrastCrop(source, box, null, scale);
  const shear = italicShear(image) || .16;
  releaseCanvas(image.canvas);
  return [() => rasterize(source, box, scale, 24, true, 1.1, shear),
    () => contrastCrop(source, box, null, 1.4, 1.2, false, { shear })];
}

function outlinedLineCrops(source, track) {
  const { height } = track;
  const box = padRect(track, Math.max(7, height * .38), Math.max(5, height * .20), source.width, source.height);
  const outlineBox = pixelRect(padRect(track, Math.max(10, height * .52), Math.max(7, height * .38), source.width, source.height));
  const fill = () => {
    const { canvas, ctx } = rasterize(source, outlineBox, 1);
    try {
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const radius = clamp(Math.round(height * .15), 3, 10);
      const ink = narrationInk(pixels, radius, "outlined").map(value => value * 255);
      return ink.some(Boolean) ? outlineMaskCrop(outlineBox, ink, Math.min(2, 1350 / outlineBox.width), "outline:native") : null;
    } finally {
      releaseCanvas(canvas);
    }
  };
  const native = () => ({ ...adaptiveCrop(source, box, 1, height, "soft-dark"), preparation: "native:soft-dark" });
  const scale = Math.min(2.3, 1350 / box.width);
  return scale > 1.1 ? [fill, native, () => adaptiveCrop(source, box, scale, height, "soft-dark")] : [fill, native];
}

function thinOutlinedLineCrops(source, region, track) {
  if (!region.narration || region.vertical || region.lines.length < 2 || track.height > 72
    || !region.tracks.some(item => item.mode === "outlined")) return [];
  const box = pixelRect(padRect(track, Math.max(9, track.height * .54), Math.max(3, track.height * .20), source.width, source.height));
  const scale = clamp(Math.round(62 / track.height), 1, Math.min(4, 1240 / box.width));
  const radius = clamp(Math.round(track.height * .15), 3, 10);
  const variants = [
    { soft: false, zoom: scale, preparation: "outline:fill" },
    { soft: true, zoom: scale, preparation: "outline:shaded" },
  ];
  if (scale >= 3) variants.push({ soft: false, zoom: scale - 1, preparation: "outline:lower-scale" });
  return variants.map(({ soft, zoom, preparation }) => () => {
    const native = rasterize(source, box, 1);
    try {
      const pixels = native.ctx.getImageData(0, 0, native.canvas.width, native.canvas.height);
      const ink = thinOutlineInk(pixels, radius, soft);
      for (let i = 0; i < ink.length; i += 1) {
        const shade = 255 - ink[i];
        pixels.data[i * 4] = pixels.data[i * 4 + 1] = pixels.data[i * 4 + 2] = shade;
      }
      native.ctx.putImageData(pixels, 0, 0);
      const image = rasterize(native.canvas, rect(0, 0, box.width, box.height), zoom, 24);
      return { ...image, box, preparation };
    } finally {
      releaseCanvas(native.canvas);
    }
  });
}

async function rereadPageTrack(readHorizontal, source, region, track, previous, accept, readKorean = readHorizontal) {
  const box = padRect(track, Math.max(7, track.height * .42), Math.max(5, track.height * .22), source.width, source.height);
  const scale = Math.min(4, 1220 / (box.width * 1.45), Math.max(1, 57 / track.height));
  const geometry = region.tracks?.find(item => item.box === track);
  if (geometry?.ellipses) {
    const words = await readTextBeforeDots(readHorizontal, source, box, region, geometry, accept);
    if (words) return { line: words, agrees: true };
  }
  const faintDark = geometry?.mode === "soft-dark" || geometry?.mode === "local-dark";
  const wide = () => contrastCrop(source, box, region, scale, 1.45);
  const raw = (stretch = 1) => rasterize(source, box, scale, 24, true, stretch);
  const polarity = geometry?.fragments || geometry?.mode.endsWith("light") ? "soft-light" : "dark";
  const opposite = oppositeArtworkPolarity(geometry);
  const masked = mode => adaptiveCrop(source, box, scale, track.height, mode);
  const coloredInk = geometry?.mode === "color";
  const brightInk = lightArtworkTrack(geometry);
  const locallyContrasting = coloredInk || brightInk || geometry?.mode === "local-contrast";
  const focused = thinOutlinedLineCrops(source, region, track).map(make => [make, false, readKorean]);
  const nativeFill = { ...region, tracks: [geometry] };
  const glowing = geometry?.mode === "colored-rim-fill";
  const filled = geometry?.inkColor ? [[() => flatColorTextCrop(source, box, geometry, scale), false]]
    : hasDistinctFill(geometry) ? [
    [() => nativeNarrationCrop(source, box, nativeFill, Math.min(scale, 60 / track.height), { upright: glowing }), false],
    [() => nativeNarrationCrop(source, box, nativeFill, scale, { upright: glowing, stretch: 1.2 }), false],
    [() => adaptiveCrop(source, box, 1, track.height, geometry.mode), false],
    [() => contrastCrop(source, box, region, clamp(52 / track.height, .75, 1.8), 1.16), false],
  ] : [];
  const smallOutline = track.height <= 32;
  const outlined = region.lines.length > 1 && geometry?.mode === "outlined" ? outlinedLineCrops(source, track) : [];
  const variants = region.narration
    ? [...filled, ...(smallOutline ? focused : []), ...outlined.map(make => [make, false]),
      ...(locallyContrasting ? [[() => gradientTextCrop(source, box, track.height, "color-contrast"), false]] : []),
      ...(brightInk ? lightArtworkCrops(source, track).map((make, index) => [make, index === 0]) : []),
      ...(coloredInk ? [[() => gradientTextCrop(source, box, track.height, "chroma-distance"), false]] : []),
      ...(brightInk ? [[() => raw(), true]] : []),
      ...(locallyContrasting ? [[() => masked("local-contrast"), false]] : []),
      [faintDark ? () => masked("local-dark") : wide, false],
      [() => masked(faintDark ? "soft-dark" : polarity), false],
      ...(opposite ? [[() => masked(opposite), false]] : []),
      ...(geometry?.mode === "dark" ? [[() => masked("outlined"), false]] : []),
      [() => raw(1.45), true], ...(!smallOutline ? focused : [])]
    : [[() => raw(), true], [() => raw(1.45), true], [wide, false],
      ...(region.localInk || region.lightInk ? [[() => gradientTextCrop(source, box, track.height, "color-contrast", region), false]] : [])];
  const attempts = previous.filter(line => coversHorizontalTrack(line, track)).map(line => ({ line, raw: false }));
  let uncertain;
  const bestReading = async (image, read = readHorizontal) => {
    if (!image) return null;
    if (onArtwork(region)) image.region = region;
    const lines = (await read(image, 7)).filter(line => (shortArtworkLine(line, region)
      || characterCount(line.original) >= (geometry?.inkColor ? 3 : region.narration ? 4 : 2))
      && coversHorizontalTrack(line, track) && accept(line));
    return lines.reduce((best, item) => !best || lineQuality(item) > lineQuality(best) ? item : best, null);
  };
  for (const [make, fromSource, read] of variants) {
    const line = await bestReading(make(), read);
    if (!line) continue;
    if (focused.length && smallOutline) {
      const fragments = attempts.map(item => item.line).filter(needsKoreanReread);
      if (fragments.some(fragment => koreanCorrection(fragment, [line]))) return { line, agrees: true };
    }
    const reading = readingKey(line.original);
    const agrees = attempts.find(item => item.line.confidence >= 78 && readingKey(item.line.original) === reading);
    if (agrees && line.confidence >= 78 && (!region.narration || Math.max(line.confidence, agrees.line.confidence) >= (filled.length ? 82 : 87))) {
      // Prefer punctuation from the original image when the confirmed words have several renderings.
      const score = (value, raw) => lineQuality(value) + (raw ? 8 : 0);
      const best = score(line, fromSource) > score(agrees.line, agrees.raw) ? line : agrees.line;
      if (!focused.length || !smallOutline || !needsKoreanReread(best)) return { line: best, agrees: true };
      uncertain ??= best;
    }
    if (line.confidence >= 91 && (!region.narration || confirmedNarration(region, [{ ...line, balloon: region }]))) {
      return { line, agrees: false };
    }
    attempts.push({ line, raw: fromSource });
  }
  if (focused.length && smallOutline) {
    const clean = attempts.find(({ line }) => line.preparation.startsWith("outline:") && mostlyKorean(line)
      && !needsKoreanReread(line) && attempts.some(other => agreesWithArtworkReading(line, other.line)));
    if (clean) return { line: clean.line, agrees: true };
  }
  if (geometry && ["dark", "soft-dark", "color"].includes(geometry.mode)) {
    const focus = padRect(track, Math.max(7, track.height * .42), Math.max(6, track.height * .30), source.width, source.height);
    const color = await bestReading(gradientTextCrop(source, focus, track.height, "color"));
    if (color && color.confidence >= 85) {
      const light = await bestReading(gradientTextCrop(source, focus, track.height, "luminance"));
      if (light && agreesWithArtworkReading(color, light)) {
        return { line: lineQuality(color) >= lineQuality(light) ? color : light, agrees: true };
      }
    }
  }
  return uncertain ? { line: uncertain, agrees: true } : null;
}

async function readTextBeforeDots(read, source, box, region, track, accept) {
  const { letters, ink, original } = track.ellipses;
  const focus = rect(box.x, box.y, Math.floor(ink.x) - Math.ceil(box.x), box.height);
  const local = { ...region, tracks: [track] };
  const scale = Math.min(3.2, 1050 / focus.width, 62 / letters.height);
  let first;
  for (const stretch of [1, 1.16]) {
    const image = nativeNarrationCrop(source, focus, local, scale, { stretch });
    const lines = await read(image, 7);
    const line = lines.find(l => l.confidence >= 79 && characterCount(l.original) >= 2 && coversHorizontalTrack(l, letters));
    if (!line) continue;
    const candidate = { ...line, original: line.original.replace(/[.…·‥\s]+$/u, "") + original,
      ink: unionRects([line.ink, ink]), preparation: image.preparation + "-letters" };
    if (!accept(candidate)) continue;
    if (first && readingKey(candidate.original) === readingKey(first.original)
      && Math.max(candidate.confidence, first.confidence) >= 86) return candidate.confidence > first.confidence ? candidate : first;
    first = candidate;
  }
  return null;
}

function mostlyKorean(line) {
  const count = line.original.match(SYLLABLE)?.length ?? 0;
  return line.confidence >= 81 && count >= 3 && count >= characterCount(line.original) * .72;
}

const onArtwork = region => Boolean(region?.narration || region?.caption);

function sameInkArea(expected, actual) {
  return sameLine(expected, actual)
    && intersectionArea(expected.ink, actual.ink) >= Math.max(area(expected.ink), area(actual.ink)) * .63;
}

function agreesWithArtworkReading(expected, actual) {
  if (expected.preparation === actual.preparation || !sameInkArea(expected, actual)) return false;
  if ((expected.preparation?.startsWith("outline:") || actual.preparation?.startsWith("outline:"))
    && needsKoreanReread(actual) && koreanCorrection(actual, [expected])) return true;
  const first = [...readingKey(expected.original)];
  const second = [...readingKey(actual.original)];
  if (first.length && first.join("") === second.join("")) {
    return actual.confidence >= 76 || first.length >= 4 && expected.confidence >= 90 && actual.confidence >= 68;
  }
  if (expected.confidence < 86 || actual.confidence < 85 || Math.min(first.length, second.length) < 8
    || Math.abs(first.length - second.length) > 1) return false;
  let prefix = 0;
  while (prefix < Math.min(first.length, second.length) && first[prefix] === second[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < Math.min(first.length, second.length) - prefix
    && first.at(-1 - suffix) === second.at(-1 - suffix)) suffix += 1;
  return prefix + suffix >= Math.max(first.length, second.length) - 1;
}

function keepConfirmedPeriod(line, readings) {
  if (line.vertical || !/[\p{L}\p{N}]$/u.test(line.original)) return line;
  return readings.find(actual => actual.confidence >= 90 && actual.original === line.original + ".") ?? line;
}

async function verifyArtworkLine(source, line, previous, read, accept) {
  const region = line.balloon;
  const track = region.tracks?.find(item => intersectionArea(item.box, line.ink) >= area(item.box) * .55);
  const trace = track?.box ?? line.ink;
  const thickness = line.vertical ? trace.width : trace.height;
  const focus = track ? unionRects([line.ink, track.box]) : line.ink;
  let box = padRect(focus, Math.max(7, thickness * .42), Math.max(5, thickness * .22), source.width, source.height);
  if ((track?.mode === "alpha" || hasDistinctFill(track)) && !line.vertical) {
    let top = box.y;
    let bottom = box.y + box.height;
    for (const neighbor of region.lines) {
      const end = neighbor.y + neighbor.height;
      if (end <= trace.y) top = Math.max(top, (end + trace.y) / 2);
      if (neighbor.y >= trace.y + trace.height) bottom = Math.min(bottom, (neighbor.y + trace.y + trace.height) / 2);
    }
    box = rect(box.x, top, box.width, bottom - top);
  }
  const scale = Math.min(4, 1220 / Math.max(box.width * 1.45, box.height), Math.max(1, 57 / Math.max(6, thickness)));
  const mode = track?.mode;
  const alternative = hasDistinctFill(track) ? mode : ({ alpha: "alpha", dark: "soft-dark", light: "soft-light", "soft-dark": "local-dark",
    "soft-light": "light", "local-dark": "soft-dark" })[mode] ?? "dark";
  const masks = new Set(track?.fragments ? ["soft-light", "soft-dark"]
    : [alternative, mode?.endsWith("light") ? "light" : "dark",
      ...(region.caption || hasDarkInkOnLightArt(region) ? ["black"] : mode === "local-dark" ? ["local-dark"] : [])]);
  const opposite = oppositeArtworkPolarity(track);
  if (opposite) masks.add(opposite);
  if (mode === "dark") masks.add("outlined");
  if (mode === "color" || mode === "local-contrast" || mode?.endsWith("light")) masks.add("local-contrast");
  const outlined = Boolean(mode?.endsWith("outlined") && line.preparation === "contrast");
  const fineOutline = thinOutlinedLineCrops(source, region, trace);
  const smallOutline = thickness <= 32;
  const focused = mode === "outlined" && region.lines.length > 1 && !line.vertical ? outlinedLineCrops(source, trace) : [];
  const glowing = mode === "colored-rim-fill";
  const variants = [
    ...(track?.inkColor ? [() => flatColorTextCrop(source, box, track, scale)] : []),
    ...(hasDistinctFill(track) ? [() => nativeNarrationCrop(source, box, { ...region, tracks: [track] },
      Math.min(scale, 60 / thickness), { upright: glowing, stretch: 1.12 })] : []),
    ...(smallOutline ? fineOutline : []),
    ...focused,
    ...(lightArtworkTrack(track) ? lightArtworkCrops(source, trace) : []),
    ...(outlined ? [() => adaptiveCrop(source, box, scale, thickness, mode)] : []),
    ...(line.preparation === "source" ? [] : [() => rasterize(source, box, scale, 24),
      ...(!line.vertical ? [() => rasterize(source, box, scale, 24, true, 1.45)] : [])]),
    ...[...masks].filter(mask => line.preparation !== "adaptive:" + mask)
      .map(mask => () => adaptiveCrop(source, box, scale, thickness, mask)),
    ...(region.caption ? [() => gradientTextCrop(source, box, thickness, "dark-luminance")] : []),
    ...(!line.vertical && masks.has("local-contrast") ? [() => gradientTextCrop(source, box, thickness, "color-contrast")] : []),
    ...(mode === "color" ? [() => gradientTextCrop(source, box, thickness, "chroma-distance")] : []),
    ...(!smallOutline ? fineOutline : []),
  ];
  const canCorrect = !line.vertical;
  const comparable = actual => actual.confidence >= 76 && (characterCount(actual.original) >= 4 || shortArtworkLine(actual, region))
    && sameInkArea(line, actual);
  const alternatives = canCorrect && (region.caption || region.lines.length > 1 || hasDistinctFill(track)) ? previous.filter(comparable) : [];
  const original = readingKey(line.original);
  const opacityVotes = mode === "alpha" && original.length >= 3 && line.confidence >= 80 ? new Set() : null;
  const outlineChecks = focused.length + Number(outlined) + (smallOutline ? fineOutline.length : 0);
  let closeMatch = false;
  for (const [index, make] of variants.entries()) {
    const image = make();
    if (!image) continue;
    if (image.preparation === line.preparation && image.preparation.startsWith("outline:")) {
      releaseCanvas(image.canvas);
      continue;
    }
    image.region = region;
    const readings = await read(image, line.vertical);
    const supporting = readings.filter(actual => agreesWithArtworkReading(line, actual));
    if (supporting.some(actual => readingKey(actual.original) === original)) return keepConfirmedPeriod(line, supporting);
    if (opacityVotes && image.preparation !== line.preparation && readings.some(actual =>
      actual.confidence >= 65 && sameInkArea(line, actual) && readingKey(actual.original) === original)) {
      opacityVotes.add(image.preparation);
      if (opacityVotes.size >= 2) return line;
    }
    if (canCorrect) {
      // An exact match across preparations is stronger than a one-character disagreement.
      for (const actual of readings) {
        if (!comparable(actual) || !accept(actual)) continue;
        const key = readingKey(actual.original);
        const peer = alternatives.find(other => readingKey(other.original) === key && agreesWithArtworkReading(actual, other)
          && (Math.max(actual.confidence, other.confidence) >= 90
            || supporting.includes(actual) && actual.confidence >= 86 && other.confidence >= 80));
        if (peer) return lineQuality(actual) >= lineQuality(peer) ? actual : peer;
        alternatives.push(actual);
      }
    }
    closeMatch ||= supporting.length > 0;
    if (closeMatch && index + 1 >= outlineChecks) return line;
  }
  return null;
}

function detachedDigitInk(image, ink) {
  const { ctx, canvas, gutter, box, scaleX, scaleY } = image;
  const { width, height, data } = ctx.getImageData(gutter, gutter, canvas.width - 2 * gutter, canvas.height - 2 * gutter);
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i += 1) mask[i] = Number(data[i * 4] < 144);
  const glyph = rect((ink.x - box.x) * scaleX, (ink.y - box.y) * scaleY, ink.width * scaleX, ink.height * scaleY);
  const parts = inkComponents(mask, width, height).filter(part => part.h >= glyph.height * .55
    && intersectionArea(glyph, rect(part.left, part.top, part.w, part.h)) >= area(glyph) * .36);
  return parts.length > 0 && parts.every(part => part.left > 0 && part.top > 0
    && part.right < width - 1 && part.bottom < height - 1);
}

async function verifySingleDigit(source, line, read) {
  const { ink, balloon: region } = line;
  if (!region?.closedContour || ink.width > region.body.width * .45 || ink.height > region.body.height * .48
    || Math.abs(ink.x + ink.width / 2 - region.body.x - region.body.width / 2) > region.body.width * .30
    || Math.abs(ink.y + ink.height / 2 - region.body.y - region.body.height / 2) > region.body.height * .34) return false;

  // A single digit needs a detached stroke and a matching reading in both crops.
  const margin = Math.max(6, ink.height * .30);
  const box = padRect(ink, margin, margin, source.width, source.height);
  const scale = clamp(58 / Math.max(6, ink.height), 1, 4);
  const contrasted = contrastCrop(source, box, region, scale);
  if (!detachedDigitInk(contrasted, ink)) {
    releaseCanvas(contrasted.canvas);
    return false;
  }
  const digit = readingKey(line.original);
  const matches = actual => readingKey(actual.original) === digit && actual.confidence >= 84 && sameInkArea(line, actual);
  if (!(await read(contrasted, 10)).some(matches)) return false;
  const original = rasterize(source, box, scale, 24);
  if (luminance(...region.color) < 128) {
    const { ctx, canvas, gutter } = original;
    const pixels = ctx.getImageData(gutter, gutter, canvas.width - 2 * gutter, canvas.height - 2 * gutter);
    const { data } = pixels;
    // Preserve the source texture when converting a light digit to dark ink for OCR.
    for (let i = 0; i < data.length; i += 4) {
      const shade = 255 - luminance(data[i], data[i + 1], data[i + 2]);
      data[i] = data[i + 1] = data[i + 2] = shade;
    }
    ctx.putImageData(pixels, gutter, gutter);
  }
  return (await read(original, 10)).some(matches);
}

function hasCompleteHorizontalReading(region, lines) {
  return region.lines.length > 0 && !likelyVertical(region) && region.lines.every(track => lines.some(line =>
    line.balloon === region && !line.vertical && line.confidence >= 92 && coversHorizontalTrack(line, track)
    && characterCount(line.original) >= 2 && !needsKoreanReread(line)));
}

function crossesRecognizedRows(region, lines) {
  // The strokes of consecutive horizontal lines can also form spurious vertical tracks.
  const rows = lines.filter(line => !line.vertical && line.balloon?.narration && line.confidence >= 86
    && characterCount(line.original) >= 4);
  return region.lines.every(track => {
    let crossed = 0;
    let height = 0;
    for (const line of rows) {
      const shared = intersectionBox(track, line.ink);
      if (shared.width < track.width * .84 || shared.height < line.ink.height * .62) continue;
      crossed += 1;
      height += shared.height;
    }
    return crossed >= 2 && height >= track.height * .54;
  });
}

async function readSlopedNarration(source, region, read, accept, selection = null) {
  const track = region.tracks[0];
  const focus = regionFocus(source, region);
  const box = selection ? intersectionBox(focus, selection) : focus;
  if (box.width < 8 || box.height < 8) return null;
  const scale = Math.min(3, 1230 / Math.max(box.width, box.height), Math.max(1, 46 / region.lineHeight));
  const crop = straightenOcrCrop(contrastCrop(source, box, region, scale));
  if (!crop.rotation || Math.abs(crop.rotation.slope - region.slope) > .09) {
    releaseCanvas(crop.canvas);
    return null;
  }
  const usable = line => characterCount(line.original) >= 4 && line.confidence >= 85
    && coversHorizontalTrack(line, region.ink) && accept(line, region);
  const first = (await read(crop, 7)).find(usable);
  if (!first) return null;
  const alternative = track.mode === "light" ? "soft-light" : track.mode === "dark" ? "soft-dark" : track.mode;
  const recheckScale = Math.max(1, scale * .81);
  const other = track.inkColor ? flatColorTextCrop(source, box, track, recheckScale)
    : adaptiveCrop(source, box, recheckScale, region.lineHeight, alternative, region);
  const readings = await read(straightenOcrCrop(other, first.textSlope), 7);
  const second = readings.find(line => usable(line) && readingKey(line.original) === readingKey(first.original));
  if (!second) return null;
  return lineQuality(second) > lineQuality(first) ? second : first;
}

function lightOutlineSeeds(tracks) {
  return tracks.filter(({ box, mode, shade, toneSupport, vertical }) => !vertical
    && (mode === "light" || mode === "soft-light") && shade < 142 && toneSupport >= 24
    && box.height >= 10 && box.height <= 42 && box.width >= box.height * 2.15)
    .sort((a, b) => b.score - a.score).slice(0, 12);
}

function lightOutlineRow(source, seed) {
  const height = seed.box.height;
  const box = pixelRect(padRect(seed.box, height * 3, height * 1.5, source.width, source.height));
  const { canvas, ctx } = rasterize(source, box, 1);
  let masks;
  try {
    masks = prepareLightOutline(ctx.getImageData(0, 0, canvas.width, canvas.height), height);
  } finally {
    releaseCanvas(canvas);
  }
  if (!masks) return null;
  const { x, y, width, height: inkHeight } = masks.box;
  const ink = rect(x + box.x, y + box.y, width, inkHeight);
  if (inkHeight > height * 3.05 || intersectionArea(ink, seed.box) < area(seed.box) * .72) return null;
  const [region] = narrationRegions([{ ...seed, box: ink, mode: "soft-light" }], source.width, source.height);
  region.outlineSeed = seed;
  region.lineHeight = height;
  return { box, region, masks };
}

function outlineMaskCrop(box, mask, scale, preparation) {
  const native = canvasOf(box.width, box.height);
  try {
    const ctx = native.getContext("2d");
    const pixels = ctx.createImageData(box.width, box.height);
    for (let i = 0; i < mask.length; i += 1) {
      const shade = 255 - mask[i];
      pixels.data[i * 4] = pixels.data[i * 4 + 1] = pixels.data[i * 4 + 2] = shade;
      pixels.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    const scaled = rasterize(native, rect(0, 0, box.width, box.height), scale, 24);
    return { ...scaled, box, preparation };
  } finally {
    releaseCanvas(native);
  }
}

function outlinedParagraphCrops(source, focus, region) {
  const heights = region.tracks.filter(track => track.mode === "outlined").map(track => track.box.height).sort((a, b) => a - b);
  if (heights.length < 2) return [];
  const lineHeight = heights[Math.floor(heights.length / 2)];
  const box = pixelRect(focus);
  const { canvas, ctx } = rasterize(source, box, 1);
  try {
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const radius = clamp(Math.round(lineHeight * .15), 3, 10);
    const scale = clamp(76 / lineHeight, 1, Math.max(1, Math.min(2.6, 1320 / Math.max(box.width, box.height))));
    const ink = thinOutlineInk(pixels, radius, false);
    const color = prepareLightOutline(pixels, lineHeight);
    // The whole paragraph keeps the baseline and word gaps when an individual crop cuts into a faint stroke.
    const crops = ink.some(Boolean) ? [() => outlineMaskCrop(box, ink, scale, "outline:paragraph")] : [];
    if (color) crops.push(() => outlineMaskCrop(box, color.fill, scale, "outline:paragraph-color"));
    return crops;
  } finally {
    releaseCanvas(canvas);
  }
}

function flatColorTextCrop(source, focus, track, scale) {
  // Keep the color recheck close to the detected line so nearby grain stays out of the crop.
  const margin = Math.max(3, track.box.height * .18);
  const box = pixelRect(intersectionBox(focus, padRect(track.box, margin, margin, source.width, source.height)));
  const { canvas, ctx } = rasterize(source, box, 1, 0, false);
  try {
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const ink = flatColorInk(pixels, track.inkColor, 18).map(value => value * 255);
    return outlineMaskCrop(box, ink, scale, "color:fill");
  } finally {
    releaseCanvas(canvas);
  }
}

function nativeNarrationCrop(source, focus, region, scale, { upright = false, stretch = 1 } = {}) {
  const box = pixelRect(focus);
  const native = rasterize(source, box, 1, 0, false);
  const { canvas, ctx } = native;
  try {
    // Extract narrow fills before resampling. Remove background trapped between paired outlines.
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    narrationCrop(native, pixels, region, true);
    ctx.putImageData(pixels, 0, 0);
    const shear = upright ? italicShear(native) * stretch : 0;
    const scaled = rasterize(canvas, rect(0, 0, box.width, box.height), scale, 24, true, stretch, shear);
    const prefix = region.tracks.every(track => track.mode === "core-light") ? "light:core" : "outline:fill";
    const preparation = prefix + (shear ? "-upright" : "-native") + (stretch === 1 ? "" : "-width:" + stretch);
    return { ...scaled, box, region, preparation };
  } finally {
    releaseCanvas(canvas);
  }
}

async function readLightOutlineRow({ box, region, masks }, read, accept) {
  const scale = Math.min(4, 1260 / Math.max(box.width, box.height), Math.max(1, 66 / region.lineHeight));
  const contour = straightenOcrCrop(outlineMaskCrop(box, masks.silhouette, scale, "outline:silhouette"));
  if (!contour.rotation) {
    releaseCanvas(contour.canvas);
    return null;
  }
  const slope = contour.rotation.slope;
  const complete = line => characterCount(line.original) >= 4 && !repeatedOrnamentReading(line.original)
    && coversHorizontalTrack(line, region.ink) && accept(line, region);
  const shapes = (await read(contour, 7)).filter(line => line.confidence >= 78 && complete(line));
  if (!shapes.length) return null;
  // Compare the whole letter shapes with an independent reading of the colored centers.
  const color = straightenOcrCrop(outlineMaskCrop(box, masks.fill, scale, "outline:color"), slope);
  const line = (await read(color, 7)).find(line => line.confidence >= 88 && complete(line)
    && shapes.some(peer => peer.original === line.original && sameLine(peer, line)));
  if (line) region.slope = slope;
  return line ?? null;
}

function pageTextCrop(tile, regions) {
  // Keep the full balloons and some surrounding art for sparse text segmentation.
  const bounds = unionRects(regions.map(region => region.bounds));
  const x = Math.floor(bounds.x) - 32;
  const y = Math.floor(bounds.y) - 32;
  const right = Math.ceil(bounds.x + bounds.width) + 32;
  const bottom = Math.ceil(bounds.y + bounds.height) + 32;
  const crop = intersectionBox(tile, rect(x, y, right - x, bottom - y));
  return area(crop) <= area(tile) * .8 ? crop : tile;
}

function hasImageDetail({ data }) {
  const [red, green, blue, alpha] = data;
  for (let pixel = 4; pixel < data.length; pixel += 4) {
    if (data[pixel] !== red || data[pixel + 1] !== green || data[pixel + 2] !== blue || data[pixel + 3] !== alpha) return true;
  }
  return false;
}

function recoverOutlinedTracks(source, tracks, isOutside) {
  const seeds = tracks.filter(track => !track.vertical && track.mode === "outlined" && track.shade < 165
    && track.score >= 14 && track.box.height <= 72 && track.box.width >= track.box.height * 3.5)
    .sort((a, b) => b.score - a.score);
  const searched = [];
  for (const seed of seeds) {
    if (searched.length >= 16) break;
    if (searched.some(box => intersectionArea(box, seed.box) >= area(seed.box) * .85)) continue;
    const { height } = seed.box;
    const box = pixelRect(padRect(seed.box, height * 1.25, height * 2.4, source.width, source.height));
    searched.push(box);
    const { canvas, ctx } = rasterize(source, box, 1, 0, false);
    let repaired;
    try {
      repaired = findThinOutlineTracks(ctx.getImageData(0, 0, canvas.width, canvas.height), box, height)
        .filter(isOutside);
    } finally {
      releaseCanvas(canvas);
    }
    const group = narrationRegions(repaired, source.width, source.height)
      .find(region => region.tracks.length >= 2 && region.lines.some(ink => sameLine({ ink }, { ink: seed.box })));
    if (!group) continue;
    // A bright edge spanning two repaired rows can look like one large stroke.
    for (let i = tracks.length - 1; i >= 0; i -= 1) {
      const track = tracks[i];
      if (track.vertical || track.box.height < height * 1.55) continue;
      const rows = group.lines.filter(ink => intersectionArea(track.box, ink) >= area(ink) * .55);
      if (rows.length >= 2) tracks.splice(i, 1);
    }
    for (const track of group.tracks) {
      const overlapping = tracks.filter(other => !other.vertical && sameLine({ ink: other.box }, { ink: track.box }));
      if (overlapping.some(other => other.box.width >= track.box.width * .91)) continue;
      for (const other of overlapping) tracks.splice(tracks.indexOf(other), 1);
      tracks.push(track);
    }
  }
}

export async function scanPage(source, sourceLayers, progress, batch = null, {
  detailed = false, signal = batch?.signal, language, parallelism = batch?.parallelism ?? 1,
} = {}) {
  signal?.throwIfAborted();
  const profile = batch?.profile ?? ocrProfile(language);
  const contours = [];
  const captions = [];
  const narration = [];
  const scale = Math.min(1, 940 / source.width);
  const closeups = detailed || scale < .7 ? detailedTiles(source) : [];
  // Keep enough overlap for joined balloons while reading fewer tiles on long pages.
  const overlap = Math.max(440, Math.ceil(source.width * scale));
  const heightLimit = source.height * scale > 2700 ? Math.max(1350, Math.min(2200, 3 * overlap)) : 1350;
  const cards = tiles(source, scale, heightLimit, overlap).map(box => ({ box, scale }));
  const wholeTiles = cards.length;
  for (const box of closeups) {
    const scale = Math.min(1, 940 / Math.max(box.width, box.height));
    const duplicate = cards.some(card => card.scale === scale && card.box.x === box.x && card.box.y === box.y
      && card.box.width === box.width && card.box.height === box.height);
    if (!duplicate) cards.push({ box, scale });
  }
  for (const [index, card] of cards.entries()) {
    progress("Ищем границы пузырей", 15 + Math.round(10 * index / cards.length));
    await yieldToBrowser();
    signal?.throwIfAborted();
    const { canvas, ctx } = rasterize(source, card.box, card.scale, 0, false);
    try {
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (!hasImageDetail(image)) continue;
      const balloons = findBalloons(image, card.box, source.height, source.width);
      mergeBalloons(contours, balloons.filter(region => region.closedContour));
      if (detailed && index < wholeTiles && profile.horizontal.startsWith("kor")) {
        const recovered = recoverGappedBalloons(image, card.box, source.height, source.width);
        mergeBalloons(contours, recovered.filter(region => !contours.some(known => overlapRatio(known.ink, region.ink) > .64)));
      }
      const tracks = index < wholeTiles || scale < .7
        ? findNarrationTracks(image, card.box, source.width, { vertical: Boolean(profile.vertical), combineTonePasses: true }) : [];
      if (card.box.width === source.width) mergeBalloons(captions, findCaptionRegions(image, card.box, tracks));
      mergeNarrationTracks(narration, tracks);
    } finally {
      releaseCanvas(canvas);
    }
  }

  const balloons = separateBalloons(contours);
  const captionRegions = captions.filter(caption => !balloons.some(region => containsBalloonInk(region, caption.ink)));
  const enclosed = [...balloons, ...captionRegions];
  const isOutside = ({ box }) => !insideEnclosedRegion(enclosed, box);
  const looseTracks = narration.filter(isOutside);
  if (detailed) recoverOutlinedTracks(source, looseTracks, isOutside);
  const outside = narrationRegions(looseTracks, source.width, source.height, { joinFragments: true });
  const regions = [...enclosed, ...outside];
  const lines = [];
  if (!regions.length) {
    const recovered = detailed ? await recoverKoreanArtwork(source, { batch, signal, language, progress }) : lines;
    return { regions: [...new Set(recovered.map(line => line.balloon))], layers: [], lines: recovered, ocrError: false };
  }
  const layers = sourceLayers.flatMap(layer => {
    const punctuation = punctuationText(layer.original);
    const lightRegion = balloonForInk(balloons, layer.ink, (region, ink) => region.lightInk
      && inBalloon(region, ink.x + ink.width / 2, ink.y + ink.height / 2));
    const mark = punctuation ? scanPunctuation(source, layer.ink, lightRegion, true) : null;
    const ink = punctuation ? mark?.ink : visibleTextInk(source, layer, lightRegion) ?? (lightRegion ? visibleTextInk(source, layer) : null);
    const dotted = isDottedPunctuation(punctuation);
    const balloon = ink && balloonForInk(balloons, ink, (region, box) => containsBalloonInk(region, box, dotted));
    if (balloon && (!mark || comparablePunctuation(mark.original) === comparablePunctuation(punctuation))) return [{ ...layer, ink, balloon }];
    if (punctuation) return [];
    for (const region of [...captionRegions, ...outside]) {
      if (region.narration && layer.soundEffect) continue;
      const visible = visibleTextInk(source, layer, region);
      if (visible) return [{ ...layer, ink: visible, balloon: region }];
    }
    return [];
  });
  const effects = sourceLayers.filter(layer => layer.soundEffect);
  const rasterRegions = regions.filter(region => {
    const shortKorean = profile.horizontal.startsWith("kor") && (region.tracks?.[0]?.shortExclamation
      || region.ink.width >= region.ink.height * 1.45 && region.ink.height >= 9);
    if (region.narration && !region.vertical && region.lines.length === 1 && region.ink.width < region.ink.height * 2.2 && !shortKorean) return false;
    const tracks = region.lines.length ? region.lines : [region.ink];
    return tracks.some(track => !coveredByLayer(track, layers));
  });
  const punctuationBalloons = new Set();
  for (const region of rasterRegions) {
    if (region.caption || region.narration) continue;
    const punctuation = scanPunctuation(source, region.ink, region);
    if (!punctuation || !containsBalloonInk(region, punctuation.ink, isDottedPunctuation(punctuation.original))) continue;
    lines.push(punctuation);
    punctuationBalloons.add(region);
  }
  const ornamentReadings = new Map();
  const artworkReadings = new Map();
  const supported = (line, region) => {
    if (!containsBalloonInk(region, line.ink, isDottedPunctuation(line.original), line.footprint)
      || region.narration && coveredByLayer(line.ink, effects)
      || coveredByLayer(line.ink, layers) || !trusted(line, region) || !visibleTextInk(source, line, region)) return false;
    if (!onArtwork(region)) return true;
    if (!repeatedOrnamentReading(line.original)) {
      const readings = artworkReadings.get(region) ?? new Set();
      readings.add(line);
      artworkReadings.set(region, readings);
      return true;
    }
    if (line.confidence >= 86) {
      const readings = ornamentReadings.get(region) ?? new Set();
      readings.add(line.ink);
      ornamentReadings.set(region, readings);
    }
    return false;
  };
  const addIfNew = (line, region) => {
    if (punctuationBalloons.has(region) || !supported(line, region)) return false;
    mergeLines(lines, [{ ...line, balloon: region }]);
    return true;
  };
  const session = batch ?? createOcrSession(signal, language, parallelism);
  const concurrentReads = Math.min(session.parallelism ?? 1, Math.max(1, Math.trunc(parallelism) || 1));
  const corroboratedNarration = new Set();
  const verifiedReadings = new Set();
  const unverifiedArtwork = [];
  const unverifiedDigits = [];
  let canReadVertically = Boolean(profile.vertical);
  let missedLineRetries = 16;
  let detailedTrackRetries = 12;
  let koreanRereads = 8;
  let koreanBalloonRetries = 8;
  let ocrError = false;
  let label = "Загружаем распознавание";
  let from = 25;
  let to = 31;
  const logger = event => {
    if (!signal?.aborted && event.status === "recognizing text") progress(label, Math.round(from + (to - from) * event.progress));
  };
  const readHorizontal = (image, mode, report = logger) => readImage(session, profile.horizontal, image, mode, report, signal, { clipWords: true });
  const readKorean = (image, mode) => readImage(session, "kor", image, mode, logger, signal, { clipWords: true });
  try {
    progress(label, from);
    const pageRegions = rasterRegions.filter(region => !region.caption && !region.narration && !punctuationBalloons.has(region));
    const readings = new Map();
    const readSparse = (crop, scale, contrast = false, report = logger) => {
      // Overlapping tiles can isolate exactly the same crop at the same resolution.
      const key = [crop.x, crop.y, crop.width, crop.height, scale, contrast].join(":");
      if (!readings.has(key)) {
        const image = contrast ? contrastCrop(source, crop, null, scale) : rasterize(source, crop, scale, 12);
        readings.set(key, readHorizontal(image, 11, report));
      }
      return readings.get(key);
    };
    const textScale = Math.min(1, 1750 / source.width);
    const pages = tiles(source, textScale, 1510, 251).map(box => ({ box, scale: textScale }));
    const largerTiles = detailed ? closeups : [];
    const totalTiles = pages.length + largerTiles.length;
    const tilePercent = tilesRead => 31 + 29 * tilesRead / totalTiles;
    const tileTargets = (box, close) => pageRegions.filter(region => intersectionArea(region.ink, box) > 0
      && (!close || !hasCompleteHorizontalReading(region, lines)));
    const keepTile = (box, tileRegions, close, read) => {
      let foundText = false;
      for (const line of read) {
        if ((!close || insideTile(line.ink, box, source))
          && addIfNew(line, balloonForInk(tileRegions, line.ink, containsBalloonInk))
          && hasWrittenText(line.original)) foundText = true;
      }
      return foundText;
    };

    // Whole-page tiles are independent. Merge by image order even when workers finish out of order.
    label = "Распознаём текст на странице";
    for (let start = 0; start < pages.length; start += concurrentReads) {
      signal?.throwIfAborted();
      const chunk = pages.slice(start, start + concurrentReads);
      const fractions = chunk.map(() => 0);
      const report = (index, fraction) => {
        if (signal?.aborted) return;
        fractions[index] = Math.max(fractions[index], fraction);
        progress(label, Math.round(tilePercent(start + fractions.reduce((sum, value) => sum + value, 0))));
      };
      progress(label, Math.round(tilePercent(start)));
      const results = await Promise.allSettled(chunk.map(async ({ box, scale }, index) => {
        try {
          const tileRegions = tileTargets(box, false);
          const read = tileRegions.length ? await readSparse(pageTextCrop(box, tileRegions), scale, false, event => {
            if (event.status === "recognizing text") report(index, event.progress);
          }) : [];
          return { box, tileRegions, read };
        } finally {
          report(index, 1);
        }
      }));
      signal?.throwIfAborted();
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
        const { box, tileRegions, read } = result.value;
        keepTile(box, tileRegions, false, read);
      }
    }

    for (const [index, box] of largerTiles.entries()) {
      signal?.throwIfAborted();
      label = "Перечитываем фрагменты крупнее";
      from = tilePercent(pages.length + index);
      to = tilePercent(pages.length + index + 1);
      progress(label, Math.round(from));
      const tileRegions = tileTargets(box, true);
      if (!tileRegions.length) continue;
      const scale = Math.min(2.4, 1160 / Math.max(box.width, box.height));
      const crop = pageTextCrop(box, tileRegions);
      const foundText = keepTile(box, tileRegions, true, await readSparse(crop, scale));
      if (!foundText && tileRegions.some(region => insideTile(region.ink, box, source) && !lines.some(line => line.balloon === region))) {
        keepTile(box, tileRegions, true, await readSparse(crop, scale, true));
      }
    }

    const slopedReadings = [];
    if (detailed) {
      label = "Выравниваем наклонные строки на рисунке";
      from = to = 60;
      const record = (reading, region) => {
        const line = { ...reading, balloon: region };
        regions.push(region);
        slopedReadings.push(line);
        lines.push(line);
        verifiedReadings.add(line);
        corroboratedNarration.add(line);
      };
      for (const region of slopedNarrationRegions(looseTracks, source.width, source.height)) {
        signal?.throwIfAborted();
        if (coveredByLayer(region.ink, layers) || slopedReadings.some(line => overlapRatio(line.ink, region.ink) >= .8)) continue;
        const reading = await readSlopedNarration(source, region, readHorizontal, supported);
        if (reading) record(reading, region);
      }
      for (const seed of lightOutlineSeeds(looseTracks)) {
        signal?.throwIfAborted();
        if (slopedReadings.some(line => intersectionArea(line.ink, seed.box) >= area(seed.box) * .8)) continue;
        const row = lightOutlineRow(source, seed);
        if (!row || !isOutside({ box: row.region.ink }) || coveredByLayer(row.region.ink, layers)) continue;
        const reading = await readLightOutlineRow(row, readHorizontal, supported);
        if (reading) record(reading, row.region);
      }
    }
    const candidates = rasterRegions.filter(region => !punctuationBalloons.has(region) && !slopedReadings.some(line =>
      region.narration && !region.vertical && intersectionArea(line.ink, region.ink) >= area(region.ink) * .76))
      .sort((a, b) => b.quality - a.quality)
      .slice(0, 100);
    const candidateMode = region => {
      const smallCjkLine = profile.vertical && region.closedContour && region.lineHeight <= 31;
      return (region.caption || region.narration || region.faintInk || smallCjkLine) && region.lines.length === 1
        ? 7 : separatedTracks(region) ? 11 : 6;
    };
    const readCandidate = async (region, box, mode, report = logger) => {
      const glowing = region.tracks?.some(track => track.mode === "colored-rim-fill");
      const useNative = !region.vertical && region.tracks?.some(hasDistinctFill);
      const scale = Math.min(4, 1300 / Math.max(box.width, box.height), Math.max(.6, 58 / region.lineHeight));
      const image = useNative ? nativeNarrationCrop(source, box, region, scale, { upright: glowing })
        : straightenOcrCrop(contrastCrop(source, box, region));
      const readMode = image.rotation && region.lines.length === 1 ? 7 : mode;
      return { read: await readHorizontal(image, readMode, report), mode: readMode };
    };
    let firstReads = new Map();
    for (const [index, region] of candidates.entries()) {
      signal?.throwIfAborted();
      label = region.narration ? "Читаем текст на иллюстрации"
        : region.caption ? "Распознаём надписи на плашках" : "Уточняем текст внутри пузырей";
      from = 60 + 30 * index / candidates.length;
      to = 60 + 30 * (index + 1) / candidates.length;
      progress(label, Math.floor(from));
      if (concurrentReads > 1 && index % concurrentReads === 0) {
        // Refinements depend on earlier results. Only the independent horizontal starts run together.
        const chunk = candidates.slice(index, index + concurrentReads).filter(region =>
          !region.vertical && (!canReadVertically || !likelyVertical(region)));
        let reported = 0;
        const report = event => {
          if (event.status !== "recognizing text" || event.progress <= reported) return;
          reported = event.progress;
          logger(event);
        };
        const readings = await Promise.allSettled(chunk.map(item =>
          readCandidate(item, regionFocus(source, item), candidateMode(item), report)));
        signal?.throwIfAborted();
        firstReads = new Map(chunk.map((item, position) => [item, readings[position]]));
      }
      if (region.vertical && crossesRecognizedRows(region, lines)) continue;
      const box = regionFocus(source, region);
      let read;
      let mode = candidateMode(region);
      if (canReadVertically && likelyVertical(region)) {
        try {
          const readColumn = image => readImage(session, profile.vertical, image, 5, logger, signal);
          const valid = line => characterCount(line.original) >= 2 && supported(line, region);
          const column = (await readColumn(contrastCrop(source, box, region))).filter(valid);
          if (!column.length) {
            const zoom = clamp(60 / region.lineHeight, 1, Math.min(5, 1400 / Math.max(box.width, box.height)));
            const polarity = luminance(...region.color) < 128 ? "light" : "dark";
            column.push(...(await readColumn(adaptiveCrop(source, box, zoom, region.lineHeight, polarity))).filter(valid));
            if (!column.length) column.push(...(await readColumn(rasterize(source, box, zoom, 24))).filter(valid));
          }
          if (column.length) {
            read = column;
            mode = 5;
          }
        } catch (error) {
          signal?.throwIfAborted();
          console.warn(error);
          canReadVertically = false;
          ocrError = true;
        }
      }
      if (region.vertical && mode !== 5) continue;
      if (!read) {
        const started = firstReads.get(region);
        if (started?.status === "rejected") throw started.reason;
        ({ read, mode } = started?.value ?? await readCandidate(region, box, mode));
      }
      if (profile.horizontal.startsWith("kor") && mode !== 5) {
        const known = lines.filter(line => line.balloon === region);
        const short = await readShortKorean(source, region, [...known, ...read], readKorean);
        if (short && supported(short, region)) {
          for (const line of known) lines.splice(lines.indexOf(line), 1);
          lines.push(short);
          if (short.shortExclamation) verifiedReadings.add(short);
          continue;
        }
      }
      const confirmed = read.filter(line => supported(line, region));
      if (mode === 5 && confirmed.some(line => characterCount(line.original) >= 2)) {
        // Sparse mode often splits an upright vertical line into individual characters.
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          if (lines[i].balloon === region) lines.splice(i, 1);
        }
      }
      let paragraph = confirmed;
      if (mode === 6 && region.tracks?.some(hasDistinctFill)) {
        const glowing = region.tracks.some(track => track.mode === "colored-rim-fill");
        const zoom = Math.min(2.4, 1400 / Math.max(box.width, box.height), Math.max(1.12, (glowing ? 63 : 54) / region.lineHeight));
        const readFill = async (scale, stretch) => (await readHorizontal(nativeNarrationCrop(source, box, region, scale,
          { upright: glowing, stretch }), 6)).filter(line => supported(line, region));
        const fill = await readFill(zoom, glowing ? 1.2 : 1);
        const attempts = [confirmed, fill];
        // Keep the whole paragraph together when its close outlines disagree at the first scale.
        if (region.lines.some(track => !fill.some(line => coversHorizontalTrack(line, track)
          && confirmed.some(peer => agreesWithArtworkReading(line, peer) && readingKey(peer.original) === readingKey(line.original))))) {
          attempts.push(await readFill(glowing ? Math.max(1, zoom * .76) : Math.min(2.8, zoom * 1.22), glowing ? 1.08 : 1.16));
        }
        paragraph = consensusLines(attempts, region);
      }
      mergeLines(lines, paragraph.map(line => ({ ...line, balloon: region })));
      if (detailed && region.narration && !region.vertical && !hasCompleteHorizontalReading(region, lines)) {
        const paragraphRead = profile.horizontal.startsWith("kor+") && confirmed.length && confirmed.every(mostlyKorean)
          ? readKorean : readHorizontal;
        for (const prepare of outlinedParagraphCrops(source, box, region)) {
          const recovered = (await paragraphRead({ ...prepare(), region }, 6)).filter(line => supported(line, region));
          mergeLines(lines, recovered.map(line => ({ ...line, balloon: region })));
        }
      }
      const weakDark = region.tracks?.some(track => track.mode === "local-dark");
      if (detailed && mode !== 5 && (region.caption || region.faintInk || weakDark)) {
        const zoom = clamp((region.faintInk ? 31 : 63) / region.lineHeight, 1, Math.min(4, 1380 / Math.max(box.width, box.height)));
        const darkOnly = weakDark || region.faintInk;
        const crop = darkOnly ? contrastCrop(source, box, region, zoom, 1, true)
          : adaptiveCrop(source, box, zoom, region.lineHeight, "local-dark", region);
        const reread = (await readHorizontal(crop, mode)).filter(line => supported(line, region));
        mergeLines(lines, reread.map(line => ({ ...line, balloon: region })));
        if (region.caption && !darkOnly && !hasCompleteHorizontalReading(region, lines)) {
          const soft = adaptiveCrop(source, box, zoom, region.lineHeight, "soft-dark", region);
          const recovered = (await readHorizontal(soft, mode)).filter(line => supported(line, region));
          mergeLines(lines, recovered.map(line => ({ ...line, balloon: region })));
        }
      }
      if (mode !== 5 && hasDarkInkOnLightArt(region) && !confirmedNarration(region, lines)) {
        const reread = (await readHorizontal(blackTextCrop(source, box, region), mode)).filter(line => supported(line, region));
        mergeLines(lines, reread.map(line => ({ ...line, balloon: region })));
      }
      const faint = region.faintInk || weakDark;
      const mixedKorean = profile.horizontal.startsWith("kor+");
      const canReread = detailed && koreanRereads > 0;
      if (mode !== 5 && profile.horizontal.startsWith("kor") && (canReread || faint && mixedKorean)) {
        const known = lines.filter(line => line.balloon === region);
        const uncertain = mixedKorean ? known.filter(line => needsKoreanReread(line)
          || (line.original.match(SYLLABLE)?.length ?? 0) >= 2
          && region.lines.some(track => sameLine(line, { ink: track }) && track.width > line.ink.width * 1.2)) : [];
        const missingLine = canReread && region.lines.length === 1 && region.ink.width >= region.ink.height * 2.5
          && (region.closedContour || known.some(line => (line.original.match(SYLLABLE)?.length ?? 0) >= 2))
          && !known.some(line => line.confidence >= 86 && hasWrittenText(line.original));
        if (uncertain.length || missingLine) {
          if (!faint || missingLine) koreanRereads -= 1;
          const zoom = clamp((missingLine ? 56 : 44) / region.lineHeight, 1, Math.min(4, 1380 / Math.max(box.width, box.height)));
          const crop = straightenOcrCrop(contrastCrop(source, box, region, zoom, 1, faint));
          const reread = (await readImage(session, "kor", crop, missingLine ? 7 : mode, logger, signal)).filter(line => supported(line, region));
          for (const line of uncertain) {
            const correction = koreanCorrection(line, reread);
            if (correction) lines[lines.indexOf(line)] = { ...correction, balloon: region };
          }
          if (missingLine) {
            const substantial = reread.filter(line => line.confidence >= 86 && (line.original.match(SYLLABLE)?.length ?? 0) >= 4
              && coversHorizontalTrack(line, region.lines[0]));
            mergeLines(lines, substantial.map(line => ({ ...line, balloon: region })));
          }
        }
      }
      if (detailed && mode !== 5 && koreanBalloonRetries > 0 && profile.horizontal.startsWith("kor")
        && region.closedContour && (region.localInk || region.lightInk || Math.min(...region.color) >= 210)) {
        const known = lines.filter(line => line.balloon === region);
        if (faint || !hasCompleteHorizontalReading(region, known) || known.some(line => line.confidence < (region.localInk ? 96 : 86))) {
          koreanBalloonRetries -= 1;
          const refined = await refineKoreanBalloon(source, region, known, readKorean, line => supported(line, region));
          for (const previous of known) {
            if (!refined.includes(previous)) lines.splice(lines.indexOf(previous), 1);
          }
          mergeLines(lines, refined.filter(line => !known.includes(line)).map(line => ({ ...line, balloon: region })));
        }
      }
      if (detailed && mode !== 5 && region.narration && region.lineHeight < 16) {
        const zoom = Math.min(6, 1300 / Math.max(box.width, box.height));
        const enlarged = await readHorizontal(contrastCrop(source, box, region, zoom), mode);
        mergeLines(lines, enlarged.filter(line => supported(line, region)).map(line => ({ ...line, balloon: region })));
      }
      const reliable = lines.some(line => line.balloon === region && line.confidence >= 83);
      const missed = (mode === 11 || region.quality >= .8) && region.lines.length <= 6 && !lines.some(line => line.balloon === region);
      if (mode !== 5 && !region.vertical && (reliable || missed || mode === 11 || region.narration)) {
        for (const track of region.lines) {
          if (!reliable && missedLineRetries <= 0) break;
          if (lines.some(line => line.balloon === region && overlapRatio(line.ink, track) > .55)) continue;
          if (!reliable) missedLineRetries -= 1;
          const retry = await readHorizontalTrack(readHorizontal, source, region, track, line => supported(line, region), reliable);
          mergeLines(lines, retry.map(line => ({ ...line, balloon: region })));
        }
      }
      if (detailed && mode !== 5 && !region.vertical) {
        for (const track of region.lines) {
          if (!detailedTrackRetries) break;
          if (track.height < 10 || track.width < track.height * 1.85 || coveredByLayer(track, layers)) continue;
          const known = lines.filter(line => line.balloon === region && sameLine(line, { ink: track }));
          const trackMode = region.tracks?.find(item => item.box === track)?.mode;
          const needsComparison = ["soft-dark", "local-dark", "color", "local-contrast", "flat-color"].includes(trackMode);
          // A recovered highlight should not skip the normal reread of its neighboring lines.
          const narrationConfirmed = !region.narration || known.some(line => corroboratedNarration.has(line))
            || confirmedNarration(region, lines.filter(line => !line.preparation?.startsWith("gradient:")));
          if (narrationConfirmed && known.some(line => coversHorizontalTrack(line, track)
            && line.confidence >= (needsComparison ? 95 : 86) && characterCount(line.original) >= 2)) continue;
          detailedTrackRetries -= 1;
          const koreanOutline = mixedKorean && region.narration && lines.some(line => line.balloon === region && mostlyKorean(line))
            && (!known.length || known.some(mostlyKorean));
          const reading = await rereadPageTrack(readHorizontal, source, region, track, known, line => supported(line, region),
            koreanOutline ? readKorean : readHorizontal);
          if (!reading) continue;
          for (const previous of known) lines.splice(lines.indexOf(previous), 1);
          const recognized = { ...reading.line, balloon: region };
          mergeLines(lines, [recognized]);
          if (region.narration && reading.agrees) corroboratedNarration.add(recognized);
        }
      }
      if (region.narration && !region.vertical && region.lines.length === 1 && !confirmedNarration(region, lines)) {
        const first = lines.find(line => line.balloon === region && line.confidence >= 89 && characterCount(line.original) >= 4
          && !corroboratedNarration.has(line));
        if (!first) continue;
        const scale = clamp(41 / region.lineHeight, 1, 5);
        const crop = weakDark ? contrastCrop(source, box, region, Math.min(5, scale * 1.25)) : rasterize(source, box, scale, 24);
        const alternative = await readHorizontal(first.textSlope ? straightenOcrCrop(crop, first.textSlope) : crop, 7);
        if (alternative.some(line => line.confidence >= 85 && readingKey(line.original) === readingKey(first.original)
          && sameLine(line, first) && supported(line, region))) corroboratedNarration.add(first);
      }
    }
    const artwork = lines.filter(line => onArtwork(line.balloon));
    const opacityReadings = new Set(artwork.filter(line => line.confidence >= 78 && line.balloon.tracks?.some(track => track.mode === "alpha"
      && intersectionArea(line.ink, track.box) >= area(track.box) * .68)));
    const eligible = artwork.filter(line => line.balloon.caption || line.confidence >= 86
      || corroboratedNarration.has(line) || opacityReadings.has(line) || line.confidence >= 78 && shortArtworkLine(line, line.balloon));
    const approvedRegions = new Set([...layers, ...eligible.filter(line => corroboratedNarration.has(line))].map(line => line.balloon));
    // A short isolated word can reach verification when the detected fill spans its whole line.
    const candidatesOnArtwork = eligible.filter(line => line.balloon.caption || approvedRegions.has(line.balloon)
      || opacityReadings.has(line) || confirmedNarration(line.balloon, eligible) || shortArtworkLine(line, line.balloon)
      || (line.confidence >= 86 && characterCount(line.original) >= 3
        && line.balloon.tracks?.some(track => track.inkColor && coversHorizontalTrack(line, track.box))));
    const nearbyText = new Set(candidatesOnArtwork.filter(line => !line.vertical && hasWrittenText(line.original)).map(line => line.balloon));
    for (const line of artwork) {
      if (line.balloon.narration && !line.vertical && line.balloon.lines.length > 1 && nearbyText.has(line.balloon)
        && !eligible.includes(line) && characterCount(line.original) >= 4) candidatesOnArtwork.push(line);
    }
    const verificationCandidates = [...candidatesOnArtwork, ...lines.filter(line => !onArtwork(line.balloon) && isSingleDigit(line.original))];
    label = "Сверяем текст с рисунком";
    for (const [index, line] of verificationCandidates.entries()) {
      signal?.throwIfAborted();
      if (verifiedReadings.has(line)) continue;
      from = 90 + 6 * index / verificationCandidates.length;
      to = 90 + 6 * (index + 1) / verificationCandidates.length;
      progress(label, Math.floor(from));
      if (isSingleDigit(line.original)) {
        if (await verifySingleDigit(source, line, readHorizontal)) verifiedReadings.add(line);
        else unverifiedDigits.push(line.ink);
        continue;
      }
      const readings = [...(artworkReadings.get(line.balloon) ?? [])];
      const readArtwork = (image, vertical) => {
        if (vertical) return readImage(session, profile.vertical, image, 5, logger, signal);
        const read = profile.horizontal.startsWith("kor+") && mostlyKorean(line) && image.preparation.startsWith("outline:")
          ? readKorean : readHorizontal;
        return read(line.textSlope ? straightenOcrCrop(image, line.textSlope) : image, 7);
      };
      const supporting = readings.filter(actual => agreesWithArtworkReading(line, actual));
      const confirmed = supporting.length ? keepConfirmedPeriod(line, supporting)
        : await verifyArtworkLine(source, line, readings, readArtwork, actual => supported(actual, line.balloon));
      if (confirmed) {
        if (confirmed !== line) Object.assign(line, confirmed);
        verifiedReadings.add(line);
      } else unverifiedArtwork.push(line.ink);
    }
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(error);
    ocrError = true;
  } finally {
    if (!batch) await session.close();
  }
  signal?.throwIfAborted();
  let verified = lines.filter(line => verifiedReadings.has(line) || !onArtwork(line.balloon) && !isSingleDigit(line.original))
    .map(line => restoreTrailingPunctuation(source, line));
  if (detailed) {
    verified = await recoverKoreanArtwork(source, {
      batch, signal, language, progress, regions, known: verified, layers,
      evidence: [...lines, ...[...artworkReadings.values()].flatMap(readings => [...readings])],
    });
    for (const region of new Set(verified.map(line => line.balloon))) {
      if (region && !regions.includes(region)) regions.push(region);
    }
  }
  const textRegions = new Set([...layers, ...verified].map(line => line.balloon));
  const ornamentOnly = new Map([...ornamentReadings].filter(([region, readings]) => !textRegions.has(region)
    && region.lines.every(track => [...readings].some(ink => intersectionArea(track, ink) >= area(track) * .7))));
  return { regions: regions.filter(region => !ornamentOnly.has(region)), layers, lines: verified, ocrError,
    rejectedArtwork: [...unverifiedArtwork, ...[...ornamentOnly.values()].flatMap(readings => [...readings])],
    rejectedDigits: unverifiedDigits };
}

function intersectionArea(a, b) {
  return overlapRatio(a, b) * Math.min(area(a), area(b));
}

function insideEnclosedRegion(regions, box) {
  return regions.some(region => containsBalloonInk(region, box)
    || intersectionArea(region.steppedBox ? region.bounds : region.ink, box) >= area(box) * .61);
}

function intersectionBox(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return rect(x, y, Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y));
}

function localBalloons(source, search) {
  // At native scale, keep thin strokes on their original pixel grid.
  search = pixelRect(search);
  const { canvas, ctx } = rasterize(source, search, Math.min(1, 1000 / Math.max(search.width, search.height)), 0, false);
  try {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const options = { selection: true };
    const contours = findBalloons(image, search, source.height, source.width, options).filter(region => region.closedContour);
    return separateBalloons(contours.length ? contours : recoverGappedBalloons(image, search, source.height, source.width, options));
  } finally {
    releaseCanvas(canvas);
  }
}

function selectionBalloons(source, box) {
  // A tight selection around lettering can cut off the oval that encloses it.
  const horizontal = clamp(box.width * .36, 9, 160);
  const vertical = clamp(Math.max(box.height * .19, box.width * .17), 9, 115);
  const regions = localBalloons(source, padRect(box, horizontal, vertical, source.width, source.height));
  if (regions.some(region => overlapRatio(region.ink, box) >= .65)) return regions;
  const { canvas, ctx } = rasterize(source, box, Math.min(1, 30 / Math.max(box.width, box.height)), 0, false);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  releaseCanvas(canvas);
  let dark = 0;
  for (let pixel = 0; pixel < data.length; pixel += 4) {
    if (data[pixel + 3] >= TRANSLUCENT_BALLOON_ALPHA && luminance(data[pixel], data[pixel + 1], data[pixel + 2]) < 112) dark += 1;
  }
  if (dark < data.length / 4 * .64) return regions;
  // The adjacent plate can extend well outside the selected words.
  const margin = clamp(source.width * .60, 120, 480);
  const expanded = localBalloons(source, padRect(box, margin, margin, source.width, source.height));
  mergeBalloons(regions, expanded.filter(region => overlapRatio(region.ink, box) >= .65));
  return regions;
}

function localCaptions(source, box, knownBand = false) {
  const vertical = knownBand ? Math.max(19, box.height * .16) : source.width * .46;
  const search = padRect(rect(0, box.y, source.width, box.height), 0, vertical, source.width, source.height);
  const scale = Math.min(1, 940 / source.width, 1350 / search.height);
  const { canvas, ctx } = rasterize(source, search, scale, 0, false);
  try {
    return findCaptionRegions(ctx.getImageData(0, 0, canvas.width, canvas.height), search);
  } finally {
    releaseCanvas(canvas);
  }
}

function localNarration(source, box, vertical = false, { joinFragments = false, sloped = false, recoverOutline = false } = {}) {
  const padding = clamp(Math.min(box.width, box.height) * .25, 14, 55);
  const crop = padRect(box, padding, padding, source.width, source.height);
  const x = Math.floor(crop.x);
  const y = Math.floor(crop.y);
  const search = rect(x, y, Math.ceil(crop.x + crop.width) - x, Math.ceil(crop.y + crop.height) - y);
  const scale = Math.min(1, 970 / Math.max(search.width, search.height));
  const { canvas, ctx } = rasterize(source, search, scale, 0, false);
  try {
    const tracks = findNarrationTracks(ctx.getImageData(0, 0, canvas.width, canvas.height), search, source.width, { vertical });
    const regions = narrationRegions(tracks, source.width, source.height, { joinFragments });
    const outlined = [];
    if (recoverOutline) {
      for (const seed of lightOutlineSeeds(tracks)) {
        if (outlined.some(region => intersectionArea(region.ink, seed.box) >= area(seed.box) * .8)) continue;
        const row = lightOutlineRow(source, seed);
        if (row && intersectionArea(box, row.region.ink) >= area(row.region.ink) * .91) outlined.push(row.region);
      }
    }
    const angled = sloped ? slopedNarrationRegions(tracks, source.width, source.height) : [];
    return [...outlined, ...angled, ...regions];
  } finally {
    releaseCanvas(canvas);
  }
}

function regionForSelection(source, box, vertical) {
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;
  const rank = regions => regions
    .filter(candidate => area(candidate.bounds) >= area(box) * .08 && overlapRatio(box, candidate.ink) >= .65)
    .map(candidate => ({
      candidate,
      score: .55 * Math.sqrt(intersectionArea(box, candidate.bounds) / area(box))
        + .3 * intersectionArea(box, candidate.ink) / area(candidate.ink)
        + (inBalloon(candidate, centerX, centerY) ? .15 : 0),
    })).sort((a, b) => b.score - a.score);
  let candidates = rank(selectionBalloons(source, box));
  if (!candidates.length) candidates = rank(localCaptions(source, box));
  if (!candidates.length) {
    const narration = localNarration(source, box, vertical, { recoverOutline: true });
    candidates = rank(narration.filter(region => region.outlineSeed));
    if (!candidates.length) candidates = rank(narration);
  }
  const [best, next] = candidates;
  return best && (!next || best.score - next.score >= .12) ? best.candidate : null;
}

export function findBalloonAround(source, ink, { outline, dotted, burst, caption, narration, vertical, footprint, slope, outlineSeed } = {}) {
  // Recheck the contour on the current artwork, including after changing PSD layers.
  if (narration) {
    if (outlineSeed) {
      const row = lightOutlineRow(source, outlineSeed);
      if (row && containsBalloonInk(row.region, ink, dotted)) return row.region;
    }
    const regions = localNarration(source, unionRects([outline, ink]), vertical, { joinFragments: true, sloped: Boolean(slope) });
    return balloonForInk(regions, ink, (region, text) => containsBalloonInk(region, text, dotted));
  }
  if (caption) return balloonForInk(localCaptions(source, caption, true), ink, (region, text) => containsBalloonInk(region, text, dotted));
  const box = outline ? unionRects([ink, outline]) : ink;
  const padding = outline ? Math.max(14, Math.min(outline.width, outline.height) * (burst ? .42 : .06)) : clamp(source.width * .32, 75, 250);
  const search = padRect(box, padding, padding, source.width, source.height);
  return balloonForInk(localBalloons(source, search), ink, (region, text) => containsBalloonInk(region, text, dotted, footprint));
}

function adaptiveCrop(source, box, scale, lineHeight, mode, region = null) {
  const alphaInk = mode === "alpha" || rimFillMode(mode);
  if (alphaInk) box = pixelRect(box);
  const image = rasterize(source, box, scale, 24, !alphaInk);
  const { canvas, ctx, gutter, scaleX, scaleY } = image;
  const pixels = ctx.getImageData(gutter, gutter, canvas.width - 2 * gutter, canvas.height - 2 * gutter);
  const radius = clamp(Math.round(lineHeight * scaleY * .24), 4, 24);
  const marks = narrationInk(pixels, radius, mode);
  for (let i = 0; i < marks.length; i += 1) {
    const inside = !region || inBalloon(region, box.x + (i % pixels.width) / scaleX,
      box.y + Math.floor(i / pixels.width) / scaleY, 2);
    const value = marks[i] && inside ? 0 : 255;
    pixels.data[i * 4] = pixels.data[i * 4 + 1] = pixels.data[i * 4 + 2] = value;
    pixels.data[i * 4 + 3] = 255;
  }
  if (alphaInk) {
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.putImageData(pixels, gutter, gutter);
  return { ...image, region, preparation: "adaptive:" + mode };
}

function blackTextCrop(source, box, region) {
  const x = Math.floor(box.x);
  const y = Math.floor(box.y);
  const pixels = rect(x, y, Math.ceil(box.x + box.width) - x, Math.ceil(box.y + box.height) - y);
  // Avoid re-interpolating black strokes that already have enough pixels.
  const scale = clamp(26 / region.lineHeight, 1, Math.min(4, 1380 / Math.max(pixels.width, pixels.height)));
  return adaptiveCrop(source, pixels, scale, region.lineHeight, "black", region);
}

function consensusLines(attempts, region) {
  const groups = [];
  for (const [index, lines] of attempts.entries()) {
    for (const line of lines) {
      const entry = { line, index };
      const group = groups.find(items => items.some(other => sameLine(other.line, line)));
      if (group) group.push(entry);
      else groups.push([entry]);
    }
  }
  return groups.flatMap(group => {
    let best = null;
    let bestScore = -Infinity;
    for (const { line } of group) {
      const reading = readingKey(line.original);
      const votes = new Set(group.filter(item => reading && readingKey(item.line.original) === reading).map(item => item.index));
      if (!region && characterCount(line.original) <= 2 && line.confidence < 90 && votes.size < 2) continue;
      if (!region && line.inkMode === "local-dark" && line.confidence < 87 && votes.size < 2) continue;
      const score = lineQuality(line) + Math.max(0, votes.size - 1) * 13;
      if (score > bestScore) {
        best = line;
        bestScore = score;
      }
    }
    return best ? [best] : [];
  });
}

async function readPreciseArea(source, box, focus, region, session, profile, signal, progress) {
  const lineHeight = region?.lineHeight ?? clamp(Math.min(focus.width / 6, focus.height / 2.8), 10, 42);
  const scale = Math.min(6, 1740 / Math.max(focus.width, focus.height), Math.max(1.25, 68 / lineHeight));
  const crossCheckScale = Math.min(scale, Math.max(1, 44 / lineHeight));
  const mode = region?.lines.length === 1 ? 7 : !region || separatedTracks(region) ? 11 : 6;
  const vertical = profile.vertical && (region ? likelyVertical(region) : focus.height > focus.width * 2.15);
  const weakDark = region?.faintInk || region?.tracks?.some(track => track.mode === "local-dark");
  const acceptable = line => intersectionArea(box, line.ink) >= area(line.ink) * .91
    && (!region || containsBalloonInk(region, line.ink, isDottedPunctuation(line.original), line.footprint))
    && (region?.closedContour || !repeatedOrnamentReading(line.original))
    && trusted(line, region) && visibleTextInk(source, line, region);
  if (region?.slope) {
    const label = "Выравниваем наклонную надпись";
    progress(label, 15);
    const read = (image, psm) => readImage(session, profile.horizontal, image, psm, () => {}, signal);
    const line = await readSlopedNarration(source, region, read, acceptable, box);
    return line ? [line] : [];
  }
  const useNative = !vertical && region?.tracks?.some(hasDistinctFill);
  const glowing = region?.tracks?.some(track => track.mode === "colored-rim-fill");
  const contrast = { make: () => useNative ? nativeNarrationCrop(source, focus, region,
    Math.min(crossCheckScale, 58 / lineHeight), { upright: glowing }) : contrastCrop(source, focus, region, scale), mode,
    label: "Читаем увеличенный фрагмент", deskew: !vertical && !glowing };
  const variants = region?.lightInk ? [
    contrast,
    { make: () => contrastCrop(source, focus, region, crossCheckScale), mode, label: "Перечитываем в другом масштабе" },
    { make: () => contrastCrop(source, focus, region, scale, 1, false, { localInk: !region.localInk }), mode,
      label: "Отделяем светлые и цветные штрихи от фона" },
    { make: () => contrastCrop(source, focus, region, scale, 1, false, { gamma: .6 }), mode, label: "Усиливаем светлые штрихи" },
  ] : [
    contrast,
    ...(useNative ? [{ make: () => nativeNarrationCrop(source, focus, region, scale, { upright: glowing, stretch: 1.2 }), mode,
      label: "Отделяем заливку букв от обводки и фона" },
    { make: () => contrastCrop(source, focus, region, crossCheckScale), mode, label: "Сверяем контуры букв" }] : []),
    ...(region?.tracks?.some(track => track.mode === "alpha") ? [{
      make: () => contrastCrop(source, focus, region, crossCheckScale), mode, label: "Проверяем буквы по прозрачности",
    }] : []),
    { make: () => adaptiveCrop(source, focus, scale, lineHeight, "dark"), mode, label: "Проверяем тёмные буквы" },
    { make: () => adaptiveCrop(source, focus, scale, lineHeight, "light"), mode, label: "Проверяем светлые буквы" },
    ...[
      ["color", "Выделяем цветные буквы"],
      ["local-contrast", "Отделяем буквы от неоднородного фона"],
      ["soft-dark", "Усиливаем слабый тёмный текст"],
      ["soft-light", "Усиливаем слабый светлый текст"],
    ].map(([inkMode, label]) => ({ make: () => adaptiveCrop(source, focus, scale, lineHeight, inkMode), mode, inkMode, label })),
    {
      make: () => adaptiveCrop(source, focus, scale, lineHeight, "local-dark", region?.closedContour ? region : null),
      mode, inkMode: "local-dark", label: "Отделяем тёмные штрихи от фона",
    },
    ...(!region || weakDark && !region.faintInk ? [{
      make: () => contrastCrop(source, focus, region, scale, 1, true),
      mode, inkMode: "local-dark", label: "Перечитываем тёмные надписи",
    }] : []),
    ...(weakDark ? [{
      make: () => contrastCrop(source, focus, region, Math.max(1, Math.min(scale * .8, 31 / lineHeight)), 1, true),
      mode, inkMode: "local-dark", label: "Проверяем штрихи в исходном масштабе",
    }] : []),
    ...(region?.narration && region.tracks.some(track => track.mode === "dark") ? [{
      make: () => adaptiveCrop(source, focus, scale, lineHeight, "outlined"),
      mode, inkMode: "outlined", label: "Читаем буквы с обводкой",
    }] : []),
    ...(region?.narration && region.tracks.some(track => track.mode === "inverse-outlined") ? [{
      make: () => adaptiveCrop(source, focus, scale, lineHeight, "inverse-outlined"),
      mode, inkMode: "inverse-outlined", label: "Читаем светлые буквы с тёмной обводкой",
    }] : []),
    ...(hasDarkInkOnLightArt(region) ? [{
      make: () => blackTextCrop(source, focus, region),
      mode, label: "Выделяем чёрные буквы на светлом фоне",
    }] : []),
    ...(region && scale > crossCheckScale * 1.10 ? [{
      make: () => contrastCrop(source, focus, region.faintInk ? region : null, crossCheckScale), mode: mode === 7 ? 7 : 11,
      label: "Перечитываем в другом масштабе",
    }] : !region ? [{
      make: () => contrastCrop(source, focus, null), mode: 6, label: "Перечитываем в другом масштабе",
    }] : []),
    { make: () => rasterize(source, focus, scale, 24), mode: mode === 7 ? 13 : 11, label: "Сверяем с исходным изображением" },
  ];
  if (vertical) {
    const polarity = region && luminance(...region.color) < 128 ? "light" : "dark";
    const columnScale = region ? null : Math.min(3, 1500 / focus.height, Math.max(1, 105 / focus.width));
    const crops = [
      () => contrastCrop(source, focus, region, columnScale),
      () => contrastCrop(source, focus, region, scale),
      () => adaptiveCrop(source, focus, scale, lineHeight, polarity),
      () => rasterize(source, focus, crossCheckScale, 24),
    ];
    variants.unshift(...crops.map(make => ({ make, language: profile.vertical, mode: 5, label: "Проверяем вертикальный текст" })));
  }
  const attempts = [];
  for (const [index, variant] of variants.entries()) {
    signal?.throwIfAborted();
    const from = 12 + 68 * index / variants.length;
    const to = from + 68 / variants.length;
    const logger = event => {
      if (!signal?.aborted && event.status === "recognizing text") progress(variant.label, Math.round(from + (to - from) * event.progress));
    };
    progress(variant.label, Math.round(from));
    try {
      const crop = variant.make();
      const image = variant.deskew ? straightenOcrCrop(crop) : crop;
      if (region?.narration) image.region = region;
      const recognized = (await readImage(session, variant.language ?? profile.horizontal, image, variant.mode, logger, signal))
        .filter(acceptable).map(line => ({ ...line, inkMode: variant.inkMode }));
      if (variant.mode === 5 && recognized.some(line => characterCount(line.original) >= 2)) return recognized;
      attempts.push(recognized);
    } catch (error) {
      signal?.throwIfAborted();
      if (variant.mode !== 5) throw error;
      console.warn(error);
    }
  }
  const completeDeskewed = region?.closedContour && region.lines.length === 1
    ? attempts.flat().find(line => line.textSlope && line.confidence >= 92 && characterCount(line.original) >= 3
      && coversHorizontalTrack(line, region.lines[0])) : null;
  if (!vertical && profile.horizontal.startsWith("kor")) {
    const readKorean = (image, psm) => readImage(session, "kor", image, psm, () => {}, signal);
    const short = await readShortKorean(source, region, attempts.flat(), readKorean, box);
    if (short && acceptable(short)) return [short];
  }
  let results = completeDeskewed ? [completeDeskewed] : consensusLines(attempts, region);
  if (!vertical && profile.horizontal.startsWith("kor+") && (weakDark || results.some(line => line.inkMode === "local-dark"))) {
    const uncertain = results.filter(needsKoreanReread);
    if (uncertain.length) {
      const label = "Уточняем тёмные корейские буквы";
      progress(label, 81);
      const crop = contrastCrop(source, focus, region, crossCheckScale, 1, true);
      const reread = (await readImage(session, "kor", crop, mode, () => {}, signal)).filter(acceptable);
      for (const line of uncertain) {
        const correction = koreanCorrection(line, reread);
        if (correction) results[results.indexOf(line)] = { ...correction, inkMode: "local-dark" };
      }
    }
  }
  if (region && !vertical) {
    progress("Перепроверяем непрочитанные строки", 83);
    const tracks = region.lines.filter(track => intersectionArea(box, track) >= area(track) * .9).slice(0, 12);
    const read = (image, psm) => readImage(session, profile.horizontal, image, psm, () => {}, signal);
    for (const track of tracks) {
      if (useNative && region.tracks.some(item => item.box === track && hasDistinctFill(item))) {
        const prior = attempts.flat().filter(line => coversHorizontalTrack(line, track));
        const checked = await rereadPageTrack(read, source, region, track, prior, acceptable);
        if (checked?.agrees) {
          results = results.filter(line => !sameLine(line, checked.line));
          results.push(checked.line);
          continue;
        }
      }
      if (results.some(line => overlapRatio(track, line.ink) >= .6)) continue;
      const retried = await readHorizontalTrack(read, source, region, track, acceptable, results.some(line => hasWrittenText(line.original)), box);
      mergeLines(results, retried);
    }
    if (profile.horizontal.startsWith("kor") && region.closedContour && (region.localInk || region.lightInk || Math.min(...region.color) >= 210)) {
      const readKorean = (image, psm) => readImage(session, "kor", image, psm, () => {}, signal);
      results = await refineKoreanBalloon(source, region, results, readKorean, acceptable, box);
    }
  }
  return results;
}

function manualTextGeometry(source, line) {
  const { ink } = line;
  const edge = Math.max(3, ink.height * .21);
  const box = padRect(ink, edge, edge, source.width, source.height);
  const { canvas, ctx } = rasterize(source, box, Math.min(1, 430 / Math.max(box.width, box.height)));
  try {
    const { width, height } = canvas;
    const { data } = ctx.getImageData(0, 0, width, height);
    const samples = [];
    for (let column = 0; column < width; column += 3) {
      for (const row of [0, height - 1]) {
        const index = (row * width + column) * 4;
        samples.push(luminance(data[index], data[index + 1], data[index + 2]));
      }
    }
    samples.sort((a, b) => a - b);
    const shade = samples[Math.floor(samples.length / 2)];
    const radius = clamp(Math.round(ink.height * .22), 3, 12);
    return { box: ink, shade, radius, vertical: line.vertical, mode: line.inkMode ?? (shade < 128 ? "light" : "dark") };
  } finally {
    releaseCanvas(canvas);
  }
}

// Confirm a doubtful reduced-page reading against the source pixels. Keep the
// second result only when it agrees on the letters and overlaps the same line.
async function confirmKoreanCrop(source, ink, original, session, signal) {
  const crop = padRect(ink, ink.height * .55, ink.height * .45, source.width, source.height);
  const { canvas, ctx, scaleX, scaleY } = rasterize(source, crop, Math.min(1.7, 720 / crop.width));
  try {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const readings = await session.readKoreanArt({ pixels: image.data, width: image.width, height: image.height }, signal);
    const target = rect((ink.x - crop.x) * scaleX, (ink.y - crop.y) * scaleY, ink.width * scaleX, ink.height * scaleY);
    return readings.find(other => other.glyphMinimum >= .92 && other.confidence >= .93
      && overlapRatio(target, other.box) >= .8 && readingKey(other.text) === readingKey(original));
  } finally {
    releaseCanvas(canvas);
  }
}

// A vertical glow can connect two rows. The first pass sometimes reads
// only the bottom row but assigns it both rows' pixels. Anchor that guess
// to its own row before comparing alternatives, in either reading order.
function alignBlurredRows(known, readings, toPage, replaced) {
  if (readings.length < 2 || !known.length) return known;
  const rows = readings.filter(r => r.confidence >= .97 && (r.glyphMinimum ?? r.minimum) >= .9
    && r.minimum >= .58 && (r.text.match(SYLLABLE)?.length ?? 0) >= 3)
    .map(r => ({ ink: toPage(r.box), key: readingKey(r.text), text: r.text, minimum: r.minimum }));
  if (rows.length < 2) return known;
  return known.map(line => {
    if (line.source !== "ocr" || line.vertical || !line.balloon?.closedContour
      || line.confidence >= 90 || replaced.has(line)) return line;
    // The blur around a long row can reach outside the curved rim at
    // the corners. Verify its core inside the same contour instead.
    const matches = rows.filter(({ ink }) => line.ink.height >= ink.height * 1.45 && sameLine(line, { ink })
      && containsBalloonInk(line.balloon, rect(ink.x + ink.width * .1, ink.y + ink.height * .15,
        ink.width * .8, ink.height * .7)));
    if (matches.length < 2) return line;
    const key = readingKey(line.original);
    const anchors = matches.filter(row => row.key === key || (key.length >= 5 && row.key.length === key.length
      && [...key].filter((letter, i) => letter !== row.key[i]).length === 1));
    if (anchors.length !== 1) return line;
    const { ink } = anchors[0];
    const stacked = matches.some(other => overlapRatio(ink, other.ink) < .12
      && Math.abs(ink.x + ink.width / 2 - other.ink.x - other.ink.width / 2) < Math.max(ink.width, other.ink.width) * .4);
    if (!stacked) return line;
    // A slanted exclamation mark may look like an unmatched closing
    // parenthesis. Require agreement on all letters and the final glyph.
    const anchor = anchors[0];
    const original = anchor.key === key && anchor.minimum >= .97 && /[!?]$/u.test(anchor.text)
      && /^[가-힣 ]+[)）]$/u.test(line.original)
      ? line.original.slice(0, -1) + anchor.text.slice(-1) : line.original;
    return { ...line, ink, original };
  });
}

async function recoverKoreanArtwork(source, {
  batch, signal, language, progress, selection, regions = [], known = [], layers = [], evidence = known,
}) {
  const profile = batch?.profile ?? ocrProfile(language);
  if (!profile.horizontal.startsWith("kor")) return known;
  if (profile.horizontal !== "kor" && ![...known, ...layers].some(mostlyKorean)) return known;
  if (!batch && (typeof Worker !== "function" || typeof OffscreenCanvas !== "function")) return known;
  const session = batch ?? createOcrSession(signal, language);
  if (!session.readKoreanArt) return known;
  const found = [];
  const replaced = new Set();
  const scope = selection ?? rect(0, 0, source.width, source.height);
  const scale = Math.min(1, 960 / scope.width);
  let retries = 4;
  const sections = tiles(scope, scale, 1080, 144);
  progress?.("Проверяем пропущенные корейские строки", 96);
  try {
    for (const section of sections) {
      signal?.throwIfAborted();
      const box = rect(scope.x + section.x, scope.y + section.y, section.width, section.height);
      const { canvas, ctx, scaleX, scaleY } = rasterize(source, box, scale);
      let readings;
      try {
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        if (!hasImageDetail(image)) continue;
        const reliable = known.filter(line => line.confidence >= 97 && characterCount(line.original) > 2);
        const alreadyRead = [...layers, ...reliable, ...found].filter(line => !replaced.has(line)
          && intersectionArea(box, line.ink) >= area(line.ink) * .85)
          .map(({ ink }) => rect((ink.x - box.x) * scaleX, (ink.y - box.y) * scaleY, ink.width * scaleX, ink.height * scaleY));
        const hints = strokeHints(known, box, scaleX, scaleY);
        readings = await session.readKoreanArt({ pixels: image.data, width: image.width, height: image.height, alreadyRead, hints }, signal);
      } finally {
        releaseCanvas(canvas);
      }
      const toPage = local => rect(box.x + local.x / scaleX, box.y + local.y / scaleY, local.width / scaleX, local.height / scaleY);
      known = alignBlurredRows(known, readings, toPage, replaced);
      for (const reading of readings) {
        const { box: local, firstWordHeight } = reading;
        let { confidence, minimum, glyphMinimum = minimum } = reading;
        let original = normalize(reading.text);
        const syllables = original.match(SYLLABLE)?.length ?? 0;
        const ink = toPage(local);
        if (scale < .95 && retries && syllables >= 2 && syllables <= 12 && confidence >= .80
          && confidence < .99 && ink.height <= 120 && ink.width < 600
          && !known.some(other => sameLine(other, { ink }) && readingKey(other.original) === readingKey(original))) {
          retries -= 1;
          const match = await confirmKoreanCrop(source, ink, original, session, signal);
          if (match) {
            confidence = Math.max(confidence, match.confidence);
            minimum = Math.max(minimum, match.minimum);
            glyphMinimum = Math.max(glyphMinimum, match.glyphMinimum);
            if (/[.!?…]$/u.test(match.text)) original = normalize(match.text);
          }
        }
        // Two-syllable answers often sit alone in a frame. Require strong evidence
        // for both glyphs instead of accepting arbitrary short marks in the art.
        const agreedWord = reading.tightWord && reading.confirmed && confidence >= .94 && glyphMinimum >= .82;
        const short = syllables === 2 && characterCount(original) === 2 && (glyphMinimum >= .94 || agreedWord) && minimum >= .48
          && local.width >= local.height * 1.1 && /^[가-힣\s.!?…。，、~]+$/u.test(original);
        const certainty = Math.max(confidence, glyphMinimum);
        // The same handwritten letters can score poorly after resampling.
        // Accept agreement on a full line only inside a verified balloon.
        const inside = syllables >= 3 && syllables === characterCount(original) && regions.find(region =>
          region.closedContour && !region.vertical && containsBalloonInk(region, ink));
        const confirmedLine = inside && reading.confirmed && confidence >= .79 && glyphMinimum >= .48;
        if (!short && !confirmedLine && (certainty < .94 || minimum < .58 || syllables < 3 || syllables < characterCount(original) * .75)) continue;
        if (local.y < 3 && section.y > 0 || local.y + local.height > section.height * scaleY - 3
          && section.y + section.height < scope.height) continue;
        const line = { original, ink, confidence: Math.round(certainty * 100), source: "ocr", preparation: "pp-ocr", vertical: false };
        if (firstWordHeight >= 2) line.firstWordSize = { inkHeight: firstWordHeight / scaleY };
        if (coveredByLayer(ink, layers) || found.some(other => sameLine(other, line))) continue;
        const key = readingKey(original);
        // Counters in bold Hangul also occur inside long lines, where the
        // short-word detector never sets tightWord. Compare each mark with
        // this line's ink, not the entire balloon or a paragraph's bounds.
        const checkStrokes = reading.tightWord || (syllables >= 3 && certainty >= .94 && ink.width > ink.height);
        const strokes = checkStrokes ? known.filter(other => isInnerStroke(other, ink)) : [];
        const partial = known.filter(other => !replaced.has(other) && !strokes.includes(other) && sameLine(other, line));
        if (partial.length) {
          const completesLine = certainty >= .97 && partial.every(other => {
            const part = readingKey(other.original);
            return part.length && part.length < key.length && key.includes(part);
          });
          const clearerSelection = selection && confidence >= .985 && minimum >= .85
            && partial.every(other => other.confidence <= 93 && overlapRatio(other.ink, ink) >= .8);
          const previous = partial.length === 1 ? partial[0] : null;
          const previousKey = previous ? readingKey(previous.original) : "";
          const confirmsCorrection = previous && (short ? certainty >= .98 && previous.confidence <= 96
            : certainty >= .99 && glyphMinimum >= .92 && previous.confidence < 97 && /^[가-힣]{5,}$/u.test(key))
            && overlapRatio(previous.ink, ink) >= .85 && /^[가-힣]+$/u.test(previousKey)
            && previousKey.length === key.length && [...key].filter((letter, index) => letter !== previousKey[index]).length === 1;
          // Curved words can be returned as several unrelated syllables.
          // A complete reading may replace fragments of this row, but must
          // never span two different balloons or discard a reliable line.
          const stronger = previous && previous.confidence < 80 && certainty >= .95 && glyphMinimum >= .9;
          const wholeRow = inside && (stronger || certainty >= .97 && glyphMinimum >= .83 || confirmedLine && certainty >= .9)
            && partial.every(other => (other.balloon === inside || !other.balloon?.closedContour)
              && overlapRatio(other.ink, ink) >= .78 && other.ink.height <= ink.height * 1.35
              && (other.confidence < 93 && characterCount(other.original) <= key.length + 1
                || other.confidence < 97 && other.ink.width < ink.width * .5 && characterCount(other.original) < key.length));
          if (!completesLine && !clearerSelection && !confirmsCorrection && !wholeRow) continue;
          if (wholeRow) {
            line.balloon = inside;
            if (previous && previousKey === key && !line.original.includes(" ") && previous.original.includes(" ")) {
              const spaced = previous.original.match(/^[가-힣 ]+/u)?.[0];
              if (spaced && readingKey(spaced) === key) line.original = spaced.trim() + line.original.slice(key.length);
            }
            if (previous && /[가-힣]$/u.test(line.original) && /[.!?…]$/u.test(previous.original)
              && previousKey.endsWith(key.slice(-2))) line.original += previous.original.slice(-1);
          }
          if (confirmsCorrection && (!wholeRow || !line.original.includes(" ")) && previous.original.match(SYLLABLE)?.length === key.length) {
            let syllable = 0;
            const suffix = original.match(/[.!?…]+$/u)?.[0];
            if (!short || !suffix) {
              line.original = previous.original.replace(SYLLABLE, () => key[syllable++]);
              if (suffix && /[가-힣]$/u.test(line.original)) line.original += suffix;
            }
            line.firstWordSize = previous.firstWordSize ?? line.firstWordSize;
            line.balloon = previous.balloon;
          }
        }
        const matching = evidence.filter(other => sameLine(other, line) && readingKey(other.original) === key)
          .sort((a, b) => lineQuality(b) - lineQuality(a))[0];
        if (matching && (!/[.!?…]$/u.test(line.original) || /[.!?…]$/u.test(matching.original))
          && (matching.original.match(/\s/gu)?.length ?? 0) >= (line.original.match(/\s/gu)?.length ?? 0)) {
          line.original = matching.original;
          line.firstWordSize = matching.firstWordSize ?? line.firstWordSize;
        }
        if (line.original.endsWith("-") && partial.some(other => other.original.endsWith("—"))) {
          line.original = line.original.slice(0, -1) + "—";
        }
        if (reading.tightWord) line.tightWord = true;
        for (const other of strokes) replaced.add(other);
        for (const other of partial) replaced.add(other);
        found.push(line);
      }
    }
  } finally {
    if (!batch) await session.close();
  }
  if (!found.length) return known;

  const kept = known.filter(line => !replaced.has(line));
  const enclosed = regions.filter(region => !region.narration);
  for (const line of found) {
    line.balloon ??= balloonForInk(enclosed, line.ink, (region, ink) => !region.vertical && containsBalloonInk(region, ink));
  }
  const floating = found.filter(line => !line.balloon);
  const neighbors = kept.filter(line => line.balloon?.narration && !line.vertical && floating.some(other =>
    Math.abs(line.ink.y - other.ink.y) <= Math.max(line.ink.height, other.ink.height) * 2));
  const byInk = new Map([...floating, ...neighbors].map(line => [line.ink, line]));
  const groups = narrationRegions([...byInk.values()].map(line => manualTextGeometry(source, line)), source.width, source.height);
  for (const group of groups) {
    const members = group.lines.map(box => byInk.get(box));
    const owners = new Set(members.map(line => line.balloon).filter(Boolean));
    const owner = owners.size === 1 ? owners.values().next().value : group;
    for (const line of members) line.balloon ??= owner;
  }
  return [...kept, ...found.map(line => restoreTrailingPunctuation(source, {
    ...line, original: normalizeArtworkDash(line.original, line.ink, line.balloon),
  }, selection))];
}

export async function scanSelection(source, box, { session: batch, signal = batch?.signal, progress = () => {}, language } = {}) {
  signal?.throwIfAborted();
  box = limitRect(box, source.width, source.height);
  if (box.width < 8 || box.height < 8) return [];
  progress("Проверяем выделенную область", 6);
  await yieldToBrowser();
  signal?.throwIfAborted();
  const selectedTrack = track => intersectionArea(box, track) >= area(track) * .72;
  const inSelection = region => region.lines.some(selectedTrack);
  const balloons = selectionBalloons(source, box).filter(inSelection);
  const captions = localCaptions(source, box).filter(region => inSelection(region) && !balloons.some(item => containsBalloonInk(item, region.ink)));
  const enclosed = [...balloons, ...captions];
  const narration = localNarration(source, box, Boolean(ocrProfile(language).vertical), { sloped: true, recoverOutline: true })
    .filter(region => inSelection(region) && !insideEnclosedRegion(enclosed, region.ink));
  const targets = [...enclosed, ...narration];
  const passes = [...targets, null];
  const session = batch ?? createOcrSession(signal, language);
  let recognized = [];
  try {
    for (const [index, region] of passes.entries()) {
      if (region && recognized.some(line => (line.balloon?.outlineSeed || line.textSlope && line.confidence >= 92)
        && intersectionArea(line.ink, region.ink) >= area(region.ink) * .80)) continue;
      // Keep complete plate readings when the last pass examines the whole selection.
      const readPlates = region ? [] : balloons.filter(balloon => balloon.steppedBox
        && balloon.lines.filter(selectedTrack).every(track => recognized.some(line => line.balloon === balloon
          && line.confidence >= 85 && coversHorizontalTrack(line, track))));
      if (readPlates.some(balloon => containsBalloonInk(balloon, box))) continue;
      const within = (label, percent) => progress(label, 8 + Math.round((index + percent / 100) * 83 / passes.length));
      const { lines } = await scanRegion(source, box, region, { precise: true, findRegion: false, session, signal, progress: within });
      for (const line of lines) {
        if (readPlates.some(balloon => containsBalloonInk(balloon, line.ink, false, line.footprint))) continue;
        if (recognized.some(other => other.balloon?.outlineSeed && intersectionArea(other.ink, line.ink) >= area(line.ink) * .76)) continue;
        const previous = region ? [] : recognized.filter(other => sameLine(line, other));
        if (previous.length > 1 || (previous[0] && overlapRatio(line.ink, previous[0].ink) < .72)) continue;
        const priorRegion = previous[0]?.balloon;
        const owner = line.balloon ?? (containsBalloonInk(priorRegion, line.ink, false, line.footprint) ? priorRegion : null)
          ?? balloonForInk(targets, line.ink, (candidate, ink) => containsBalloonInk(candidate, ink,
            isDottedPunctuation(line.original), line.footprint) && visibleTextInk(source, line, candidate));
        const original = normalizeArtworkDash(line.original, line.ink, owner);
        mergeLines(recognized, [{ ...line, original, balloon: owner }]);
      }
    }
    recognized = await recoverKoreanArtwork(source, {
      batch: session, signal, language, progress, selection: box, regions: targets, known: recognized,
    });
  } finally {
    if (!batch) await session.close();
  }
  const lengths = new Map(recognized.map(line => [line, characterCount(line.original)]));
  const complete = recognized.filter(line => !recognized.some(other => lengths.get(other) > lengths.get(line)
    && (other.confidence >= line.confidence - 12 || other.vertical && !line.vertical)
    && intersectionArea(line.ink, other.ink) >= area(line.ink) * .56));
  const floating = complete.filter(line => !line.balloon && hasWrittenText(line.original));
  const grouped = narrationRegions(floating.map(line => manualTextGeometry(source, line)), source.width, source.height);
  for (const line of floating) line.balloon = grouped.find(region => region.lines.includes(line.ink));
  signal?.throwIfAborted();
  return sortText(complete);
}

export async function scanRegion(source, box, region, {
  signal, precise = false, findRegion = true, session: batch, progress = () => {}, language,
} = {}) {
  signal?.throwIfAborted();
  box = limitRect(box, source.width, source.height);
  if (box.width < 8 || box.height < 8) return { lines: [], region: null };
  const profile = batch?.profile ?? ocrProfile(language);
  if (!region && findRegion) region = regionForSelection(source, box, Boolean(profile.vertical));
  const markRegion = region && intersectionArea(box, region.ink) >= area(region.ink) * .9 ? region : null;
  const markBox = markRegion ? (precise ? intersectionBox(box, region.ink) : region.ink) : box;
  const symbols = !region?.caption && !region?.narration && scanPunctuation(source, markBox, markRegion);
  if (symbols) {
    if (!punctuationFitsBalloon(symbols, region)) region = findBalloonAround(source, symbols.ink, { dotted: true }) ?? region;
    if (punctuationFitsBalloon(symbols, region)) return { lines: [{ ...symbols, balloon: region }], region };
  }
  const focus = precise && region ? intersectionBox(box, regionFocus(source, region))
    : region && intersectionArea(box, region.ink) >= area(region.ink) * .9 ? regionFocus(source, region) : box;
  const session = batch ?? createOcrSession(signal, language);
  const canReadVertically = profile.vertical && region && likelyVertical(region);
  const ignoreProgress = () => {};
  const accept = line => trusted(line, region) && visibleTextInk(source, line, region)
    && (region?.closedContour || !repeatedOrnamentReading(line.original))
    && intersectionArea(box, line.ink) >= area(line.ink) * .65;
  const readHorizontal = (image, mode) => readImage(session, profile.horizontal, image, mode, ignoreProgress, signal);
  const results = [];
  try {
    if (region?.outlineSeed) {
      progress("Отделяем обводку от букв", 15);
      const row = lightOutlineRow(source, region.outlineSeed);
      const reading = row && await readLightOutlineRow(row, readHorizontal, (line, candidate) =>
        intersectionArea(box, line.ink) >= area(line.ink) * .91
        && containsBalloonInk(candidate, line.ink) && visibleTextInk(source, line, candidate));
      if (reading) {
        const balloon = row.region;
        return { lines: [restoreTrailingPunctuation(source, { ...reading, balloon }, box)], region: balloon };
      }
      if (!findRegion) return { lines: [], region };
    }
    if (precise) {
      if (focus.width < 8 || focus.height < 8) return { lines: [], region };
      let lines = await readPreciseArea(source, box, focus, region, session, profile, signal, progress);
      if (!lines.length && region && findRegion) {
        region = null;
        lines = await readPreciseArea(source, box, box, null, session, profile, signal,
          (label, percent) => progress(label, 83 + Math.round(percent * .14)));
      }
      lines = lines.map(line => restoreTrailingPunctuation(source, { ...line, balloon: region }, box));
      if (findRegion) {
        lines = await recoverKoreanArtwork(source, {
          batch: session, signal, language, progress, selection: box, regions: region ? [region] : [], known: lines,
        });
      }
      return { lines: sortText(lines), region: region ?? lines[0]?.balloon ?? null };
    }
    if (canReadVertically) {
      try {
        const vertical = await readImage(session, profile.vertical, contrastCrop(source, focus, region), 5, ignoreProgress, signal);
        results.push(...vertical.filter(accept));
      } catch (error) {
        signal?.throwIfAborted();
        console.warn(error);
      }
    }
    if (!results.some(line => hasWrittenText(line.original))) {
      const mode = region?.lines.length === 1 ? 7 : region && separatedTracks(region) ? 11 : 6;
      const horizontal = await readHorizontal(straightenOcrCrop(contrastCrop(source, focus, region)), mode);
      if (profile.horizontal.startsWith("kor")) {
        const readKorean = (image, psm) => readImage(session, "kor", image, psm, ignoreProgress, signal);
        const short = await readShortKorean(source, region, horizontal, readKorean, box);
        if (short && accept(short)) return { lines: [short], region };
      }
      mergeLines(results, horizontal.filter(accept));
    }
    if (region && !results.some(line => line.vertical)) {
      const tracks = region.lines.filter(track => intersectionArea(box, track) >= area(track) * .8).slice(0, 12);
      for (const track of tracks) {
        if (results.some(line => overlapRatio(line.ink, track) >= .6)) continue;
        const retry = await readHorizontalTrack(readHorizontal, source, region, track, accept, results.some(line => hasWrittenText(line.original)));
        mergeLines(results, retry);
      }
    }
    if (!results.some(line => hasWrittenText(line.original))) {
      const scale = clamp(840 / Math.max(focus.width, focus.height), .5, 4);
      const retry = await readHorizontal(rasterize(source, focus, scale, 20), 11);
      mergeLines(results, retry.filter(accept));
    }
    signal?.throwIfAborted();
    return { lines: sortText(results).map(line => restoreTrailingPunctuation(source, { ...line, balloon: region }, box)), region };
  } finally {
    if (!batch) await session.close();
  }
}
