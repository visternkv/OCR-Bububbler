import { loadScript } from "./assets.mjs";
import { comparePhraseNumbers, formatScriptLine, isStarNumber, numberLabel, parsePhraseNumber, parseScript } from "./model.mjs";

const parts = new Set(["word/document.xml", "word/numbering.xml", "word/styles.xml"]);
const xmlLimit = 6_000_000;
const textLimit = 2_000_000;
const docxLimit = 24_000_000;
const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function child(node, name) {
  return Array.from(node?.children ?? []).find(element => element.localName === name);
}

function attribute(element, name = "val") {
  return element?.getAttributeNS(element.namespaceURI, name) ?? element?.getAttribute(name) ?? null;
}

function xml(bytes) {
  if (!bytes) return null;
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (/<!DOCTYPE|<!ENTITY/iu.test(raw)) throw new Error("Не удалось прочитать содержимое документа Word.");
  const root = new DOMParser().parseFromString(raw, "application/xml").documentElement;
  if (root.localName === "parsererror") throw new Error("Содержимое DOCX повреждено.");
  return root;
}

function wordWeights(root, styles) {
  const defaults = child(child(child(root, "docDefaults"), "rPrDefault"), "rPr");
  const defaultStyles = new Map();
  for (const [id, style] of styles) {
    if (/^(1|true|on)$/iu.test(attribute(style, "default"))) defaultStyles.set(attribute(style, "type"), id);
  }
  function bold(properties) {
    const flag = child(properties, "b");
    if (flag) return !/^(0|false|off)$/iu.test(attribute(flag) ?? "1");
    // Some exporters only record the face name. Never import its family.
    const face = child(properties, "rFonts");
    if (/bold(?:\s*italic)?$/iu.test(attribute(face, "hAnsi") || attribute(face, "ascii") || "")) return true;
    return undefined;
  }
  // In style definitions w:b toggles the inherited weight. In a run it is
  // an absolute override, including an explicit w:val="0" inside bold text.
  const toggles = new Map();
  function toggle(id) {
    if (!id) return false;
    if (toggles.has(id)) return toggles.get(id);
    const visited = new Set();
    let flipped = false;
    for (let key = id; key && !visited.has(key);) {
      visited.add(key);
      const style = styles.get(key);
      if (bold(child(style, "rPr"))) flipped = !flipped;
      key = attribute(child(style, "basedOn"));
    }
    toggles.set(id, flipped);
    return flipped;
  }
  const normal = Boolean(bold(defaults));
  return paragraph => {
    const id = attribute(child(child(paragraph, "pPr"), "pStyle")) ?? defaultStyles.get("paragraph");
    const base = normal !== toggle(id);
    return run => {
      const props = child(run, "rPr");
      const character = attribute(child(props, "rStyle")) ?? defaultStyles.get("character");
      return bold(props) ?? (base !== toggle(character));
    };
  };
}

function paragraphText(paragraph, weightFor) {
  const pieces = [];
  const spans = [];
  let length = 0;
  function append(value, bold) {
    pieces.push(value);
    if (bold) spans.push([length, length + value.length]);
    length += value.length;
  }
  function visit(node, bold = false) {
    if (node.localName === "t" && node.namespaceURI === paragraph.namespaceURI) {
      append(node.textContent, bold);
    } else if (node.localName === "br" || node.localName === "cr") {
      append("\n", bold);
    } else if (node.localName === "tab") {
      append("\t", bold);
    } else if (!["pPr", "rPr", "del", "moveFrom", "p"].includes(node.localName)) {
      if (node.localName === "r" && weightFor) bold = weightFor(node);
      for (const nested of node.children) visit(nested, bold);
    }
  }
  for (const element of paragraph.children) visit(element);
  const raw = pieces.join("");
  const text = raw.trim();
  if (!weightFor) return { text };
  const weights = new Uint8Array(raw.length);
  for (const [from, to] of spans) weights.fill(1, from, to);
  const start = raw.length - raw.trimStart().length;
  return { text, weights: weights.subarray(start, start + text.length) };
}

function listDefinitions(numbering) {
  const abstracts = new Map();
  const lists = new Map();
  for (const entry of numbering?.children ?? []) {
    if (entry.localName === "abstractNum") abstracts.set(attribute(entry, "abstractNumId"), entry);
    if (entry.localName === "num") lists.set(attribute(entry, "numId"), entry);
  }
  return { abstracts, lists };
}

function paragraphList(paragraph, styles) {
  const properties = child(paragraph, "pPr");
  const direct = child(properties, "numPr");
  let id = attribute(child(direct, "numId"));
  let level = attribute(child(direct, "ilvl"));
  let style = attribute(child(properties, "pStyle"));
  const seen = new Set();
  while (style && !seen.has(style) && (id === null || level === null)) {
    seen.add(style);
    const definition = styles.get(style);
    const inherited = child(child(definition, "pPr"), "numPr");
    id ??= attribute(child(inherited, "numId"));
    level ??= attribute(child(inherited, "ilvl"));
    style = attribute(child(definition, "basedOn"));
  }
  return { id, level: Number(level) };
}

function listNumber(paragraph, definitions, styles, counters) {
  const { id, level } = paragraphList(paragraph, styles);
  if (!id || id === "0" || !Number.isInteger(level) || level < 0 || level > 8) return null;
  const list = definitions.lists.get(id);
  const abstract = definitions.abstracts.get(attribute(child(list, "abstractNumId")));
  const atLevel = (node, name, target) => Array.from(node?.children ?? []).find(item =>
    item.localName === name && Number(attribute(item, "ilvl")) === target);
  const overrideFor = target => atLevel(list, "lvlOverride", target);
  const schemeFor = target => child(overrideFor(target), "lvl") ?? atLevel(abstract, "lvl", target);
  const startAt = target => Number(attribute(child(overrideFor(target), "startOverride"))
    ?? attribute(child(schemeFor(target), "start")) ?? 1);
  const scheme = schemeFor(level);
  const format = attribute(child(scheme, "numFmt"));
  const display = attribute(child(scheme, "lvlText"));
  if (format === "bullet" && isStarNumber(display)) return display;
  if (format && format !== "decimal" && format !== "decimalZero") return null;

  const levels = counters.get(id) ?? [];
  const current = levels[level] === undefined ? startAt(level) : levels[level] + 1;
  levels.length = level + 1;
  levels[level] = current;
  counters.set(id, levels);
  if (level === 1 && /^\s*%1[.,]%2[.)]?\s*$/u.test(display ?? "")) {
    return parsePhraseNumber((levels[0] ?? startAt(0)) + "." + current);
  }
  return parsePhraseNumber(current);
}

function numberedIfNeeded(text, blocks, firstNumber) {
  if (parseScript(text).blocks.length) return text;
  return blocks.map((block, index) => numberLabel(index + firstNumber) + ". " + block).join("\n");
}

async function readWordParagraphs(bytes, formatted = false) {
  await loadScript("vendor/fflate.js");
  let entries;
  try {
    entries = globalThis.fflate.unzipSync(bytes, {
      filter(file) {
        if (!parts.has(file.name)) return false;
        if (file.originalSize > xmlLimit) throw new Error("Word XML is too large");
        return true;
      },
    });
  } catch {
    throw new Error("Не удалось открыть DOCX. Проверьте, что файл сохранён в формате Word .docx.");
  }
  const document = xml(entries["word/document.xml"]);
  const body = child(document, "body");
  if (!body) throw new Error("В DOCX не найден основной текст.");
  const definitions = listDefinitions(xml(entries["word/numbering.xml"]));
  const styleRoot = xml(entries["word/styles.xml"]);
  const styles = new Map(Array.from(styleRoot?.children ?? []).map(style => [attribute(style, "styleId"), style]));
  const weightsFor = formatted ? wordWeights(styleRoot, styles) : null;
  const counters = new Map();
  const paragraphs = [];
  for (const paragraph of body.getElementsByTagNameNS(body.namespaceURI, "p")) {
    const { text, weights } = paragraphText(paragraph, weightsFor?.(paragraph));
    const number = listNumber(paragraph, definitions, styles, counters);
    if (text) paragraphs.push({ text, number, weights });
  }
  return paragraphs;
}

async function readDocx(bytes, firstNumber) {
  const paragraphs = await readWordParagraphs(bytes);
  const formatted = paragraphs.map(({ text, number }) =>
    number && !parseScript(text).blocks.length ? formatScriptLine(number, text) : text);
  return numberedIfNeeded(formatted.join("\n"), paragraphs.map(paragraph => paragraph.text), firstNumber);
}

function readTxt(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes.includes(0)) throw new Error("TXT должен содержать обычный текст.");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1251").decode(bytes);
  }
}

async function openTranslationFile(file) {
  const name = file.name.toLowerCase();
  const word = name.endsWith(".docx");
  if (!word && !name.endsWith(".txt")) throw new Error("Выберите DOCX или TXT. Старый файл .doc можно пересохранить в Word как .docx.");
  if (file.size > (word ? docxLimit : textLimit)) throw new Error(word ? "Размер DOCX должен быть до 24 МБ." : "Размер TXT должен быть до 2 МБ.");
  return { word, bytes: new Uint8Array(await file.arrayBuffer()) };
}

export async function readTranslationFile(file, { firstNumber = 1 } = {}) {
  const { word, bytes } = await openTranslationFile(file);
  const raw = word ? await readDocx(bytes, firstNumber) : readTxt(bytes);
  if (!raw.trim()) throw new Error("В файле нет текста перевода.");
  if (word) return raw;
  const lines = raw.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean);
  return numberedIfNeeded(raw, lines, firstNumber);
}

function explicitPhrases(text, weights) {
  const output = [];
  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    const line = match[0];
    const { blocks, errors } = parseScript(line);
    if (!blocks.length) continue;
    if (errors.length) throw new Error(errors[0]);
    const { number, lines } = blocks[0];
    const phrase = lines[0].trim();
    const end = match.index + line.trimEnd().length;
    if (!isStarNumber(number)) output.push({ number, text: phrase, weights: weights?.subarray(end - phrase.length, end) });
  }
  return output;
}

export async function readNumberedTranslationFile(file, { weightsByNumber } = {}) {
  const { word, bytes } = await openTranslationFile(file);
  const paragraphs = word ? await readWordParagraphs(bytes, Boolean(weightsByNumber)) : [{ text: readTxt(bytes), number: null }];
  const phrases = new Map();
  for (const paragraph of paragraphs) {
    const explicit = explicitPhrases(paragraph.text, paragraph.weights);
    const numbered = explicit.length || !paragraph.number || isStarNumber(paragraph.number) ? explicit : [paragraph];
    for (const { number, text, weights } of numbered) {
      if (!text) continue;
      if (phrases.has(number)) throw new Error("Номер " + number + " встречается дважды.");
      phrases.set(number, text);
      if (weights) weightsByNumber.set(number, weights);
    }
  }
  if (!phrases.size) throw new Error("В файле нет пронумерованных реплик.");
  return phrases;
}

function escapeXmlText(text) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, "")
    .replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function wordParagraph(lines) {
  const body = lines.map(line => line.split("\t").map(part =>
    '<w:t xml:space="preserve">' + escapeXmlText(part) + "</w:t>").join("<w:tab/>")).join("<w:br/>");
  return "<w:p><w:r>" + body + "</w:r></w:p>";
}

function translationParagraphs(input) {
  if (input instanceof Map) {
    return [...input].sort(([a], [b]) => comparePhraseNumbers(a, b)).map(([number, text]) => {
      const [first, ...rest] = text.split(/\r\n?|\n/u);
      return wordParagraph([formatScriptLine(number, first), ...rest]);
    }).join("");
  }
  const { blocks, lines } = parseScript(input);
  const opening = lines.slice(0, blocks[0]?.start ?? lines.length).map(line => wordParagraph([line]));
  const numbered = blocks.map(block => wordParagraph([
    formatScriptLine(block.number, block.lines[0]),
    ...lines.slice(block.start + 1, block.end),
  ]));
  return opening.join("") + numbered.join("");
}

export async function writeTranslationDocx(input, name) {
  const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const contentTypes = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    <Override PartName="/word/document.xml" ContentType="${docxMime}.main+xml"/>
  </Types>`;
  const relationships = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  </Relationships>`;
  const document = `<w:document xmlns:w="${wordNamespace}"><w:body>${translationParagraphs(input)}</w:body></w:document>`;
  await loadScript("vendor/fflate.js");
  const { strToU8, zipSync } = globalThis.fflate;
  const archive = zipSync({
    "[Content_Types].xml": strToU8(declaration + contentTypes),
    "_rels/.rels": strToU8(declaration + relationships),
    "word/document.xml": strToU8(declaration + document),
  });
  return new File([archive], name, { type: docxMime });
}
