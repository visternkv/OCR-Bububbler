const NUMBER_TOKEN = "(?:\\d+(?:[.,]\\d+)?|\\*+)";
const NUMBERED_LINE = new RegExp([
  "^\\s*(?:\\[\\s*(" + NUMBER_TOKEN + ")\\s*\\]",
  "|(?:№|#)\\s*(" + NUMBER_TOKEN + ")(?:\\s*[.):：\\-–—])?",
  "|(?:\\(\\s*)?(" + NUMBER_TOKEN + ")\\s*[.):：\\-–—])\\s*(.*)$",
].join(""), "u");
const BARE_NUMBERED_LINE = /^\s*(\d{1,5})[ \t]+(.*)$/u;
const BARE_EXTRA_NUMBERED_LINE = /^\s*(\d+[.,]\d+|\*+)(?:[ \t]+(.*)|\s*)$/u;
const PART_NUMBER = /^[1-9]\d{0,4}\.[1-9]\d{0,4}$/u;
const KOREAN = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/u;
let lastSpotId = 0;

export const MAX_PHRASE_NUMBER = 99_999;
export const isStarNumber = number => typeof number === "string" && /^\*+$/u.test(number);

export function parsePhraseNumber(value) {
  const label = String(value ?? "").trim();
  if (isStarNumber(label)) return label;
  const match = label.match(/^(\d{1,5})(?:[.,](\d{1,5}))?$/u);
  if (!match || Number(match[1]) < 1 || match[2] !== undefined && Number(match[2]) < 1) return null;
  const base = Number(match[1]);
  return match[2] === undefined ? base : base + "." + Number(match[2]);
}

export function numberLabel(number) {
  if (number == null) return "—";
  if (isStarNumber(number)) return number;
  const [base, part] = String(number).split(".");
  return base.padStart(2, "0") + (part === undefined ? "" : "." + part);
}

export const phraseNumberBase = number => typeof number === "string" ? Number(number.split(".")[0]) || 0 : number ?? 0;
export const numberWithBase = (number, base) => typeof number === "string" ? base + number.slice(number.indexOf(".")) : base;

export function comparePhraseNumbers(a, b) {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (isStarNumber(a)) return isStarNumber(b) ? a.length - b.length : 1;
  if (isStarNumber(b)) return -1;
  const part = number => typeof number === "string" ? Number(number.split(".")[1]) : 0;
  return phraseNumberBase(a) - phraseNumberBase(b) || part(a) - part(b);
}

export const hasKorean = text => KOREAN.test(text);
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const hasOriginal = spot => Boolean(!spot.pending && spot.original?.trim());
export const hasMainNumber = spot => Number.isInteger(spot.number) && spot.number > 0;
export const hasNumber = spot => hasMainNumber(spot)
  || typeof spot.number === "string" && (PART_NUMBER.test(spot.number) || isStarNumber(spot.number));

export function punctuationText(text = "") {
  const normalized = text.normalize("NFKC").replace(/\s+/gu, "").replace(/⋯/gu, "...").replace(/[·・。]/gu, ".");
  return /^[.,!?;:—–-]+$/u.test(normalized) ? normalized : "";
}

export const comparablePunctuation = text => punctuationText(text).replace(/[—–]/gu, "-");
export const isDottedPunctuation = text => /[.:]/u.test(punctuationText(text));

export function translationFor(translations, spot) {
  if (!hasNumber(spot)) return "";
  const assignment = translations.get(spot.id) ?? translations.get(spot.number);
  return (typeof assignment === "string" ? assignment : assignment?.text)?.trim() ?? "";
}

function numberedLine(line, useBareNumbers) {
  const marked = line.match(NUMBERED_LINE);
  const label = marked && (marked[1] ?? marked[2] ?? marked[3]);
  const part = line.match(BARE_EXTRA_NUMBERED_LINE);
  // A bare 41.1 label would otherwise be read as number 41 followed by text starting with 1.
  if (part && (part[1] !== label || isStarNumber(part[1]))) return [part[1], part[2] ?? ""];
  if (marked) return [label, marked[4]];
  return useBareNumbers ? line.match(BARE_NUMBERED_LINE)?.slice(1) : null;
}

export function parseScript(input) {
  const phrases = new Map();
  const entries = new Map();
  const blocks = [];
  const errors = [];
  let current = null;
  const lines = input.replace(/^\uFEFF/u, "").split(/\r\n?|\n/u);
  const first = lines.find(line => line.trim()) ?? "";
  const useBareNumbers = BARE_EXTRA_NUMBERED_LINE.test(first) || !NUMBERED_LINE.test(first) && BARE_NUMBERED_LINE.test(first);
  for (const [index, line] of lines.entries()) {
    const match = numberedLine(line, useBareNumbers);
    if (match) {
      const [label, text] = match;
      const number = parsePhraseNumber(label);
      current = { number, lines: [text], start: index, end: index + 1, prefix: line.slice(0, line.length - text.length) };
      blocks.push(current);
      if (number === null) {
        errors.push("Проверьте номер «" + label.slice(0, 20) + "». Каждая часть номера должна быть от 1 до 99999.");
      } else if (entries.has(number)) {
        errors.push("Номер " + number + " встречается дважды.");
      } else {
        entries.set(number, current);
      }
    } else if (current) {
      current.lines.push(line.trim());
      current.end = index + 1;
    } else if (line.trim()) {
      errors.push("Строка " + (index + 1) + " должна начинаться с номера.");
    }
  }
  for (const [number, block] of entries) phrases.set(number, block.lines.join("\n").trim());
  return { phrases, errors, entries, blocks, lines };
}

export function formatScriptLine(number, text) {
  return numberLabel(number) + (isStarNumber(number) ? "" : ".") + (text ? " " + text : "");
}

export function renumberScript(input, numberFor, additions = new Map()) {
  const { blocks, lines } = parseScript(input);
  const pending = [...additions].sort(([a], [b]) => comparePhraseNumbers(a, b));
  const output = lines.slice(0, blocks[0]?.start ?? lines.length);
  const deleted = new Set();
  let next = 0;
  for (const block of blocks) {
    const number = numberFor(block.number);
    // Preserve extra copies in an invalid draft so that a duplicate number cannot erase two lines.
    if (number === null && !deleted.has(block.number)) {
      deleted.add(block.number);
      continue;
    }
    const target = number ?? block.number;
    while (next < pending.length && comparePhraseNumbers(pending[next][0], target) < 0) output.push(formatScriptLine(...pending[next++]));
    output.push(formatScriptLine(target, block.lines[0]));
    for (let line = block.start + 1; line < block.end; line += 1) output.push(lines[line]);
  }
  while (next < pending.length) output.push(formatScriptLine(...pending[next++]));
  return output.join("\n").trim();
}

export function replaceScriptPhrase(input, number, value) {
  const text = value.trim();
  const { entries, lines } = parseScript(input);
  const entry = entries.get(number);
  if (!entry) return renumberScript(input, current => current, new Map([[number, text]]));
  let end = entry.end;
  while (end > entry.start + 1 && !lines[end - 1].trim()) end -= 1;
  const prefix = entry.prefix.trimEnd();
  if (!text && /^\s*\d+(?:[.,]\d+)?$/u.test(prefix)) {
    return renumberScript(input, current => current === number ? null : current, new Map([[number, ""]]));
  }
  return [...lines.slice(0, entry.start), prefix + (text ? " " + text : ""), ...lines.slice(end)].join("\n");
}

export function formatScript(phrases) {
  return [...phrases].sort(([a], [b]) => comparePhraseNumbers(a, b)).map(([number, text]) => formatScriptLine(number, text)).join("\n");
}

export function pluralPhrases(number) {
  const lastTwo = number % 100;
  if (lastTwo >= 11 && lastTwo <= 14) return number + " реплик";
  const forms = { 1: "реплика", 2: "реплики", 3: "реплики", 4: "реплики" };
  return number + " " + (forms[number % 10] ?? "реплик");
}

export function localNumber(label = "") {
  const tagged = label.match(/^\s*(?:\[\s*|[№#]\s*|(?:bubble|text|реплика|слой|текст)[_\s-]+)?(\d+(?:[.,]\d+)?|\*+)(?=$|[\s.\-–—):\]_])/iu);
  return parsePhraseNumber(tagged?.[1]);
}

export function rect(x, y, width, height) {
  return { x, y, width, height };
}

export function limitRect(box, width, height) {
  const x = clamp(box.x, 0, width);
  const y = clamp(box.y, 0, height);
  return rect(x, y, clamp(box.x + box.width, x, width) - x, clamp(box.y + box.height, y, height) - y);
}

export function padRect(box, dx, dy, width, height) {
  return limitRect(rect(box.x - dx, box.y - dy, box.width + 2 * dx, box.height + 2 * dy), width, height);
}

export function unionRects(boxes) {
  const x = Math.min(...boxes.map(box => box.x));
  const y = Math.min(...boxes.map(box => box.y));
  const right = Math.max(...boxes.map(box => box.x + box.width));
  const bottom = Math.max(...boxes.map(box => box.y + box.height));
  return rect(x, y, right - x, bottom - y);
}

export function overlapRatio(a, b) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return width * height / Math.max(1, Math.min(a.width * a.height, b.width * b.height));
}

export function readingOrder(spots) {
  const rows = [];
  const sorted = [...spots].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  for (const spot of sorted) {
    const row = rows.at(-1);
    const height = Math.min(row?.first.box.height ?? 0, spot.box.height);
    if (row && spot.box.y - row.first.box.y <= Math.max(7, height * .36)) {
      row.spots.push(spot);
    } else {
      rows.push({ first: spot, spots: [spot] });
    }
  }
  return rows.flatMap(row => row.spots.sort((a, b) => a.box.x - b.box.x));
}

function availableExtraNumber(number, used) {
  if (!used.has(number)) return number;
  if (isStarNumber(number)) {
    while (used.has(number)) number += "*";
    return number;
  }
  const [base, part] = number.split(".").map(Number);
  let next = part;
  do {
    next += 1;
    if (next > MAX_PHRASE_NUMBER) throw new Error("Максимальная часть номера реплики — 99999.");
    number = base + "." + next;
  } while (used.has(number));
  return number;
}

export function assignNumbers(spots, numbered = new Set()) {
  let candidate = 1;
  for (const spot of spots) {
    const preferred = hasOriginal(spot) ? spot.preferredNumber : null;
    const number = typeof preferred === "string" ? availableExtraNumber(preferred, numbered) : preferred;
    spot.number = number && !numbered.has(number) ? number : null;
    if (spot.number) numbered.add(spot.number);
  }
  for (const spot of spots) {
    if (spot.number !== null || !hasOriginal(spot)) continue;
    while (numbered.has(candidate)) candidate += 1;
    spot.number = candidate;
    numbered.add(candidate);
  }
  return spots;
}

function numberAfter(spots, previous, used = new Set()) {
  const groups = new Map();
  for (const spot of spots) {
    if (isStarNumber(spot.number)) {
      spot.number = availableExtraNumber(spot.number, used);
      used.add(spot.number);
      continue;
    }
    const base = phraseNumberBase(spot.number);
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(spot);
  }
  // Only a main phrase advances chapter numbering. Parts of that phrase share its new base.
  for (const [base, group] of [...groups].sort(([a], [b]) => a - b)) {
    const main = group.some(hasMainNumber);
    if (main) {
      do {
        previous += 1;
        if (previous > MAX_PHRASE_NUMBER) throw new Error("Максимальный номер реплики в главе — 99999.");
      } while (used.has(previous));
    }
    for (const spot of group) {
      const number = numberWithBase(spot.number, main ? previous : base);
      spot.number = typeof number === "string" ? availableExtraNumber(number, used) : number;
      used.add(spot.number);
    }
  }
  return previous;
}

export function continueNumbers(spots, previous, used = new Set()) {
  const confirmed = spots.filter(hasNumber);
  if (previous) return numberAfter(confirmed, previous, used);
  for (const spot of confirmed) {
    if (hasMainNumber(spot)) continue;
    spot.number = availableExtraNumber(spot.number, used);
    used.add(spot.number);
  }
  return confirmed.filter(hasMainNumber).reduce((highest, spot) => Math.max(highest, spot.number), 0);
}

function inkBox(spot) {
  return spot.inkBoxes?.length ? unionRects(spot.inkBoxes.map(entry => entry.box)) : spot.box;
}

function sharedArea(a, b) {
  const sizes = [a.width * a.height, b.width * b.height];
  return overlapRatio(a, b) * Math.min(...sizes) / Math.max(1, ...sizes);
}

function containsCenter(box, inner) {
  const x = inner.x + inner.width / 2;
  const y = inner.y + inner.height / 2;
  return x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
}

function originalLines(text) {
  return text.normalize("NFC").split("\n").map(line => line.replace(/[\s\p{Punctuation}]/gu, "")).filter(Boolean);
}

function matchesSplitBalloon(fresh, old, ink) {
  const outline = fresh.balloon?.enclosingBounds;
  return outline && old.source !== "manual" && old.balloon && !old.balloon.enclosingBounds
    && sharedArea(outline, old.balloon.bounds) > .75
    && old.inkBoxes?.some(entry => containsCenter(fresh.balloon.bounds, entry.box) && overlapRatio(entry.box, ink) > .75);
}

export function mergeRecognizedSpots(existing, detected, { selection = null } = {}) {
  const spots = [...existing];
  const used = new Set();
  const oldInk = existing.map(inkBox);
  const oldText = existing.map(spot => originalLines(spot.original));
  let added = false;
  let changed = false;
  for (const fresh of detected) {
    const ink = inkBox(fresh);
    const freshText = originalLines(fresh.original);
    const recoveredLines = previous => previous.length > 0 && freshText.length > previous.length
      && previous.every(line => freshText.includes(line));
    let match = -1;
    let best = .42;
    for (const [index, old] of existing.entries()) {
      if (used.has(index) || (fresh.preferredNumber && old.preferredNumber && fresh.preferredNumber !== old.preferredNumber)) continue;
      const samePreferred = fresh.preferredNumber && fresh.preferredNumber === old.preferredNumber;
      const sameBubble = fresh.balloon && old.balloon && ((!fresh.sharedBalloon && !old.sharedBalloon) || samePreferred)
        && sharedArea(fresh.balloon.bounds, old.balloon.bounds) > .72;
      const foundBubble = fresh.balloon && !old.balloon && !fresh.sharedBalloon
        && overlapRatio(ink, oldInk[index]) >= .82 && recoveredLines(oldText[index]);
      const splitBubble = matchesSplitBalloon(fresh, old, ink);
      const manualScore = old.pending && overlapRatio(ink, old.box) >= .85 && containsCenter(old.box, ink) ? .65
        : old.source === "manual" ? sharedArea(fresh.box, old.box) : 0;
      const selectedPart = selection && containsCenter(oldInk[index], ink) && overlapRatio(ink, oldInk[index]) >= .87;
      const score = Math.max(sharedArea(ink, oldInk[index]), manualScore, sameBubble || foundBubble || splitBubble || selectedPart ? .62 : 0);
      if (score > best) {
        match = index;
        best = score;
      }
    }
    if (match < 0) {
      spots.push(fresh);
      added = changed = true;
      continue;
    }

    used.add(match);
    const old = existing[match];
    if (selection && !old.pending) {
      const oldArea = oldInk[match].width * oldInk[match].height;
      const coverage = overlapRatio(selection, oldInk[match]) * Math.min(1, selection.width * selection.height / oldArea);
      if (coverage < .82) continue;
    }
    if (old.pending) {
      spots[match] = { ...old, pending: false, original: fresh.original, ocrLanguage: fresh.ocrLanguage, confidence: fresh.confidence,
        inkBoxes: fresh.inkBoxes, balloon: fresh.balloon, vertical: fresh.vertical, typeHint: fresh.typeHint,
        handwrittenLettering: fresh.handwrittenLettering, firstWordSize: fresh.firstWordSize };
      added ||= !hasNumber(old);
      changed = true;
      continue;
    }
    const newLayer = fresh.inkBoxes?.some(entry => entry.layerKey != null
      && !old.inkBoxes?.some(previous => previous.layerKey === entry.layerKey));
    const splitBubble = matchesSplitBalloon(fresh, old, ink);
    const preciseReading = selection && old.source !== "layer" && fresh.original !== old.original
      && freshText.length >= oldText[match].length;
    const improvedText = !old.originalEdited && (!old.original || splitBubble || recoveredLines(oldText[match])
      || preciseReading || (old.source === "ocr" && freshText.length >= oldText[match].length
        && (fresh.source === "layer" || newLayer || fresh.confidence > old.confidence)));
    const improvedOutline = fresh.balloon && (!old.balloon || splitBubble);
    const changedLettering = fresh.handwrittenLettering !== undefined && Boolean(old.handwrittenLettering) !== fresh.handwrittenLettering;
    const measuredFirstWord = fresh.firstWordSize && !old.firstWordSize && fresh.original === old.original;
    if (!improvedText && !improvedOutline && !changedLettering && !measuredFirstWord) continue;
    spots[match] = {
      ...old,
      ...(improvedText && { original: fresh.original, ocrLanguage: fresh.ocrLanguage, confidence: fresh.confidence }),
      ...((improvedText || measuredFirstWord) && { firstWordSize: fresh.firstWordSize }),
      ...(improvedText && (old.source !== "manual" || preciseReading) && { inkBoxes: fresh.inkBoxes, source: fresh.source }),
      ...(improvedOutline && { balloon: fresh.balloon, sharedBalloon: fresh.sharedBalloon, inkBoxes: fresh.inkBoxes }),
      ...(improvedOutline && !old.customBox && old.source !== "manual" && { box: fresh.box, recommendedSize: fresh.recommendedSize }),
      ...(changedLettering && { handwrittenLettering: fresh.handwrittenLettering }),
    };
    changed = true;
  }
  return { spots: added ? readingOrder(spots) : spots, added, changed };
}

export function numberChapterFrom(groups, start) {
  const used = new Set();
  const fixed = spot => hasNumber(spot) && (spot.numberLocked || !hasOriginal(spot));
  let previous = 0;
  for (const [index, spots] of groups.entries()) {
    for (const spot of spots) {
      if (!hasNumber(spot)) continue;
      if (index < start || fixed(spot)) used.add(spot.number);
      if (index < start && hasMainNumber(spot)) previous = Math.max(previous, spot.number);
    }
  }
  return groups.map((spots, index) => {
    if (index < start) return spots;
    const copies = spots.map(spot => ({ ...spot }));
    const automatic = readingOrder(copies.filter(spot => hasOriginal(spot) && !fixed(spot)));
    assignNumbers(automatic, previous ? new Set() : used);
    if (previous) numberAfter(automatic, previous, used);
    for (const spot of copies.filter(hasMainNumber)) previous = Math.max(previous, spot.number);
    if (previous > MAX_PHRASE_NUMBER) throw new Error("Максимальный номер реплики в главе — 99999.");
    return copies;
  });
}

export function makeSpot(data) {
  return {
    id: String(++lastSpotId),
    number: null,
    original: "",
    source: "manual",
    type: "auto",
    size: null,
    align: "center",
    cover: true,
    ...data,
  };
}
