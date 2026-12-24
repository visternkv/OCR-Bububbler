import { inBalloon } from "./balloons.mjs";

export const HORIZONTAL_SCALE = .8;
export const MIN_TYPE_SIZE = 1;
export const MAX_TYPE_SIZE = 2000;
export const DEFAULT_TYPE_SIZE = 32;
export const MIN_AUTO_TYPE_SIZE = 4;
export const MAX_AUTO_TYPE_SIZE = 50;

const titleFaces = [
  ["ccLower", "CC WildWordsLower", "CCWildWordsLower-Regular", "CCWildWordsLower-Regular.ttf"],
  ["ccLowerBold", "CC WildWordsLower Bold", "CCWildWordsLower-Bold", "CCWildWordsLower-Bold.ttf"],
  ["ccLowerItalic", "CC WildWordsLower Italic", "CCWildWordsLower-Italic", "CCWildWordsLower-Italic.ttf"],
  ["ccLowerBoldItalic", "CC WildWordsLower Bold Italic", "CCWildWordsLower-BoldItalic", "CCWildWordsLower-BoldItalic.ttf"],
  ["wizland", "Wizland", "Wizland", "Wizland.ttf"],
  ["troubleside", "Troubleside", "TroubleSide", "Troubleside.ttf"],
  ["federov2", "Federov2", "Federov2-Regular", "federov2_regular.ttf"],
  ["plainScript", "Plainscript", "PlainScriptCTT", "PlainScriptCTT.ttf"],
  ["zametka", "Zametka_Parletter", "Zametka_Parletter", "Zametka_Parletter.otf"],
  ["fregat", "Fregat", "Fregat", "Fregat_regular.otf"],
  ["beerMoney", "beer money", "beermoney", "beer_money.ttf"],
  ["chekharda", "Chekharda", "Chekharda-BoldItalic", "Chekharda-BoldItalic.ttf"],
  ["maler", "Maler", "Maler-Regular", "Maler.ttf"],
  ["sunday", "Sunday", "Sunday-Regular", "Sunday-Regular.ttf"],
  ["euroComic", "v_EuroComic", "v_EuroComic", "v_EuroComic_v1.05.ttf"],
  ["domino", "A_Domino", "ADomIno", "adomino.ttf"],
];

const jakobRegular = {
  name: "JakobCTT", psd: "JakobCTT-Regular", asset: "jakob-ctt.ttf",
  local: ["JakobCTT", "JakobCTT Regular", "JakobCTT-Regular", "Jakob CTT"],
  fallback: "Georgia, serif", fallbackWeight: 400,
};

export const FACES = {
  acme: { name: "A.C.M.E.", psd: "ACMENormal", asset: "acme.ttf", local: ["A.C.M.E.", "A.C.M.E", "ACME", "A.C.M.E. Regular"], fallback: 'Balsamiq, "Trebuchet MS", sans-serif', fallbackWeight: 700 },
  wild: { name: "WildWordsRus", psd: "WildWordsRus", asset: "wild-words-rus.ttf", local: ["WildWordsRus", "Wild", "Wild Regular", "Wild-Regular"], fallback: 'Balsamiq, "Trebuchet MS", sans-serif', fallbackWeight: 700, fallbackStyle: "italic" },
  campbell: { name: "v_CCJeffCampbell", psd: "v_CCJeffCampbell", asset: "jeff-campbell.ttf", local: ["v_CCJeffCampbell", "v_CCJeffCampbell Regular", "v_CCJeffCampbell-Regular", "v_CC Jeff Campbell"], fallback: '"Arial Black", Balsamiq, sans-serif', fallbackWeight: 700 },
  yada: { name: "v_CCYadaYadaYadaInt", psd: "v_CCYadaYadaYadaInt-Regular", asset: "yada-yada-yada-int.ttf", local: ["v_CCYadaYadaYadaInt", "v_CCYadaYadaYadalnt", "v_CCYadaYadaYadaInt Regular", "v_CC Yada Yada Yada Int"], fallback: "Golos, Arial, sans-serif", fallbackWeight: 700 },
  teslic: { name: "Teslic'sDocument", psd: "TeslicsDocument-Regular", asset: "teslics-document.ttf", local: ["Teslic'sDocument", "Teslic's Document", "TeslicsDocument", "TeslicsDocument-Regular"], fallback: "Georgia, serif", fallbackWeight: 400 },
  jakob: { ...jakobRegular, name: "JakobCTT, полужирный", psd: "JakobCTT-Bold", local: ["JakobCTT Bold", "JakobCTT-Bold", "JakobCTTBold", "Jakob CTT Bold"], fallbackWeight: 700, bold: true },
  jakobRegular,
  manga: { name: "Manga Temple", psd: "MangaTemple", asset: "manga-temple.ttf", local: ["Manga Temple", "MangaTemple"], fallback: 'Balsamiq, "Trebuchet MS", sans-serif', fallbackWeight: 700 },
  ...Object.fromEntries(titleFaces.map(([id, name, psd, asset]) => [id, {
    name, psd, asset, local: [psd, name], fallback: "Golos, Arial, sans-serif", fallbackWeight: 400,
  }])),
};

export const TYPES = {
  dialogue: { label: "Обычная фраза", font: "acme" },
  thought: { label: "Мысли", font: "wild" },
  shout: { label: "Крик", font: "campbell" },
  square: { label: "Квадратные", font: "yada" },
  joy: { label: "Облачки (радость)", font: "acme" },
  wave: { label: "Волнистые", font: "teslic" },
  aside: { label: "Короткие вне пузырей", font: "jakob" },
  manga: { label: "Manga Temple", font: "manga" },
};

const litresStyle = {
  types: {
    dialogue: { label: "Основа", font: "ccLower", width: 90 },
    excitement: { label: "Волнение", font: "wizland", width: 90 },
    joy: { label: "Радость", font: "ccLower", width: 90, caps: "upper" },
    shout: { label: "Крик", font: "troubleside", width: 90 },
    infoShoujo: { label: "Инфо-текст · сёдзе", font: "federov2", width: 80 },
    infoShonen: { label: "Инфо-текст · сёнэн", font: "plainScript", width: 100 },
    aside: { label: "Текст вне облаков", font: "zametka", width: 90 },
    system: { label: "Система", font: "fregat", width: 90 },
  },
  fontWidths: { beerMoney: 80, chekharda: 80, maler: 80 },
  aliases: { thought: "dialogue", wave: "excitement", square: "infoShoujo", manga: "dialogue" },
};

const editorAliases = { excitement: "wave", infoShoujo: "square", infoShonen: "square", system: "square" };

export const TITLE_TEMPLATES = {
  litres: { label: "ЛитРес стандарт", ...litresStyle },
  sister: {
    label: "Сестра",
    types: {
      dialogue: { ...TYPES.dialogue, label: "Основа" },
      thought: TYPES.thought,
      shout: { ...TYPES.shout, label: "Крики" },
      square: TYPES.square,
      joy: TYPES.joy,
      wave: TYPES.wave,
      aside: { ...TYPES.aside, label: "Короткие фразы вне баблов" },
    },
    character: { width: 80, kerning: "normal" },
    autoSize: { min: 32, max: 36 },
    aliases: { ...editorAliases, manga: "dialogue" },
  },
  dog: {
    label: "Пёс",
    types: {
      dialogue: { ...TYPES.dialogue, label: "Основа" },
      thought: TYPES.thought,
      shout: { label: "Крики", font: "manga" },
      aside: { ...TYPES.aside, label: "Вне" },
      whisper: { label: "Шёпот", font: "jakobRegular" },
      info: { label: "Инфо", font: "sunday", width: 100 },
    },
    character: { width: 80, bold: false, italic: false },
    aliases: {
      square: "info", infoShoujo: "info", infoShonen: "info", system: "info",
      manga: "shout", joy: "dialogue", wave: "dialogue", excitement: "dialogue",
    },
  },
  vbi: {
    label: "ВБИ",
    types: {
      dialogue: { label: "Основа", font: "wild" },
      thought: { ...TYPES.thought, fillColors: { "#000000": "Чёрный", "#4d4d4d": "Серый 70%", "#ffffff": "Белый" } },
      shout: { ...TYPES.shout, font: "euroComic" },
      joy: { ...TYPES.joy, label: "Радость" },
      info: { label: "Инфо", font: "yada" },
      wave: { ...TYPES.wave, label: "Плач, волнение" },
      aside: { label: "Вне", font: "jakobRegular" },
      notes: { label: "Примечания", font: "domino", width: 100 },
    },
    character: { width: 80, bold: false, italic: false },
    aliases: {
      square: "info", infoShoujo: "info", infoShonen: "info", system: "info",
      excitement: "wave", manga: "shout",
    },
  },
};

export function typesForTemplate(template) {
  return TITLE_TEMPLATES[template]?.types ?? TYPES;
}

export function typeInTemplate(type, template) {
  if (Object.hasOwn(typesForTemplate(template), type)) return type;
  const aliases = TITLE_TEMPLATES[template]?.aliases ?? editorAliases;
  return Object.hasOwn(aliases, type) ? aliases[type] : undefined;
}

const shapeTypes = new WeakMap();
const median = numbers => {
  const sorted = [...numbers].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const typeLabels = [
  ["thought", /(?:^|[\s\[\]_.-])(?:мысли|мысль|thoughts?)(?=$|[\s\[\]_.:—-])/iu],
  ["shout", /(?:^|[\s\[\]_.-])(?:крики?|shout|yell)(?=$|[\s\[\]_.:—-])/iu],
  ["whisper", /(?:^|[\s\[\]_.-])(?:ш[её]пот|whisper)(?=$|[\s\[\]_.:—-])/iu],
  ["square", /(?:^|[\s\[\]_.-])(?:квадратн(?:ый|ые|ая)|square|rectangle)(?=$|[\s\[\]_.:—-])/iu],
  ["joy", /(?:^|[\s\[\]_.-])(?:радость|joy|happy)(?=$|[\s\[\]_.:—-])/iu],
  ["wave", /(?:^|[\s\[\]_.-])(?:волнист(?:ый|ые|ая)|рукопис(?:ь|ная|ный|ные)|плач|wavy|handwritten)(?=$|[\s\[\]_.:—-])/iu],
  ["aside", /(?:^|[\s\[\]_.-])(?:вне(?:\s+(?:баблов|пузырей|облаков))?|aside)(?=$|[\s\[\]_.:—-])/iu],
  ["excitement", /(?:^|[\s\[\]_.-])(?:волнение|excitement)(?=$|[\s\[\]_.:—-])/iu],
  ["infoShonen", /(?:^|[\s\[\]_.-])(?:с[её]н[еэ]н|shounen|shonen)(?=$|[\s\[\]_.:—-])/iu],
  ["infoShoujo", /(?:^|[\s\[\]_.-])(?:с[её]дзе|shoujo|shojo|инфо[ -]текст)(?=$|[\s\[\]_.:—-])/iu],
  ["info", /(?:^|[\s\[\]_.-])(?:инфо|info)(?=$|[\s\[\]_.:—-])/iu],
  ["system", /(?:^|[\s\[\]_.-])(?:система|system)(?=$|[\s\[\]_.:—-])/iu],
  ["notes", /(?:^|[\s\[\]_.-])(?:примечани[ея]|сноск[аи]|notes?)(?=$|[\s\[\]_.:—-])/iu],
];

export function typeFromLayerName(name = "") {
  return typeLabels.find(([, pattern]) => pattern.test(name))?.[0];
}

function outlineType(balloon) {
  const { left, right } = balloon.rows;
  const widths = Array.from(right, (edge, row) => Math.max(0, edge - left[row] + 1));
  if (widths.length < 16 || balloon.bounds.width < 22) return "dialogue";
  const sections = (start, end) => widths.slice(Math.round(start * widths.length), Math.round(end * widths.length));
  const middle = median(sections(.32, .68));
  const upper = median(sections(.12, .22));
  const lower = median(sections(.78, .88));
  if (middle > 0 && Math.min(upper, lower) >= .87 * middle && Math.max(upper, lower) <= middle * 1.12) return "square";

  const strong = widths.map((width, row) => width >= middle * .29 ? row : -1).filter(row => row >= 0);
  if (strong.length < 10) return "dialogue";
  const centralRows = strong.slice(Math.floor(strong.length * .23), Math.ceil(strong.length * .77));
  const centerX = balloon.originX + median(centralRows.map(row => (left[row] + right[row] + 1) / 2)) * balloon.scaleX;
  const centerY = balloon.rowTop + (strong[0] + strong.at(-1) + 1) / 2 * balloon.scaleY;
  const halfX = middle / 2 * balloon.scaleX;
  const halfY = (strong.at(-1) - strong[0] + 1) / 2 * balloon.scaleY;
  if (!inBalloon(balloon, centerX, centerY)) return "dialogue";

  const radii = [];
  const count = 72;
  const step = Math.max(.012, 1 / Math.min(halfX, halfY));
  for (let index = 0; index < count; index += 1) {
    const angle = index * Math.PI * 2 / count;
    const dx = Math.cos(angle) * halfX;
    const dy = Math.sin(angle) * halfY;
    let distance = .4;
    while (distance < 2.25 && inBalloon(balloon, centerX + distance * dx, centerY + distance * dy)) distance += step;
    radii.push(distance);
  }
  const value = (series, index) => series[(index + count) % count];
  const smooth = radii.map((radius, i) => (value(radii, i - 1) + radius * 2 + value(radii, i + 1)) / 4);
  const peaks = [];
  for (let i = 0; i < count; i += 1) {
    const top = smooth[i];
    if (top <= value(smooth, i - 1) || top < value(smooth, i + 1)) continue;
    const around = [1, 2, 3, 4, 5, 6, 7];
    const leftMin = Math.min(...around.map(offset => value(smooth, i - offset)));
    const rightMin = Math.min(...around.map(offset => value(smooth, i + offset)));
    const depth = top - Math.max(leftMin, rightMin);
    if (depth < .055) continue;
    const sharpness = (top - (value(smooth, i - 2) + value(smooth, i + 2)) / 2) / depth;
    peaks.push({ depth, sharpness });
  }
  const depth = median(peaks.map(peak => peak.depth)) ?? 0;
  const sharpness = median(peaks.map(peak => peak.sharpness)) ?? 0;
  if (peaks.length >= 5 && depth >= .135 && sharpness >= .47) return "shout";
  if (peaks.length >= 5 && depth >= .123) {
    const tail = Math.max(...radii) > median(radii) * 1.36;
    return tail ? "joy" : "thought";
  }
  // Small smooth undulations still form a wave. Angular corners on their own do not.
  return peaks.filter(peak => peak.depth >= .066 && peak.sharpness < .49).length >= 3 ? "wave" : "dialogue";
}

export function detectBalloonType(balloon) {
  if (balloon?.burst) return "shout";
  if (!balloon?.rows) return "dialogue";
  if (!shapeTypes.has(balloon)) shapeTypes.set(balloon, outlineType(balloon));
  return shapeTypes.get(balloon);
}

function inferredType(spot, translation, template) {
  const text = translation || spot.original;
  if (template && spot.balloon?.caption) return "infoShoujo";
  const balloon = spot.balloon?.narration ? null : spot.balloon;
  if (!balloon && spot.source !== "demo") {
    if (template === "litres" || template === "dog" || template === "vbi") return "aside";
    const brief = text.trim().replace(/\s+/gu, " ");
    if (brief && brief.length <= 32 && brief.split(" ").length <= 5) return "aside";
  }
  const shaped = detectBalloonType(balloon);
  if ((shaped === "thought" || shaped === "dialogue") && /[♡♥♪♫]/u.test(spot.original + " " + text)) return "joy";
  if (shaped === "dialogue" && spot.handwrittenLettering) return "wave";
  if (shaped === "dialogue" && /[!！]{2,}/u.test(spot.original + " " + text)) return "shout";
  return shaped;
}

export function typeFor(spot, translation = "", template = "") {
  return typeInTemplate(spot.type, template) ?? typeInTemplate(spot.typeHint, template)
    ?? typeInTemplate(inferredType(spot, translation, template), template) ?? "dialogue";
}

export function typePresetFor(spot, translation, template) {
  return typesForTemplate(template)[typeFor(spot, translation, template)];
}

export function fontIdFor(spot, translation = "", template = "") {
  const id = spot.character?.font || typePresetFor(spot, translation, template).font;
  if (id !== "ccLower") return id;
  const { bold, italic } = spot.character ?? {};
  if (bold && italic) return "ccLowerBoldItalic";
  if (bold) return "ccLowerBold";
  if (italic) return "ccLowerItalic";
  return id;
}

function pixelsPerPoint(value) {
  const density = Number(value);
  if (!Number.isFinite(density) || density <= 0) return 1;
  return density / 72;
}

export function pointScale(resolution) {
  // PSD stores both resolutions in pixels per inch, even when displaying centimeters.
  return {
    x: pixelsPerPoint(resolution?.horizontalResolution),
    y: pixelsPerPoint(resolution?.verticalResolution),
  };
}
