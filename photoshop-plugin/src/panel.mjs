import { platform } from "os";
import { action, app } from "photoshop";
import { entrypoints, storage, host, versions } from "uxp";
import { MAX_PHRASE_NUMBER, numberLabel, overlapRatio, unionRects } from "../../dist/model.mjs";
import { makeBridge } from "./bridge.mjs";
import { makeCompatibilityBridge, scanControllerForHost } from "./compat-bridge.mjs";
import { phraseList } from "./phrase-list.mjs";
import { setupTemplates } from "./template-panel.mjs";
import { setupShortcuts } from "./shortcuts.mjs";
import {
  addNumbers, assignType, documentPreview, insertionGuides, numberedGuides, numberSpots, placeTranslation, requireDocument,
  scanDocument, selectedTextLayers, selectionArea,
} from "./document.mjs";

const byId = id => document.getElementById(id);
const scanButton = byId("scan");
const preciseButton = byId("precise-scan");
const manualText = byId("manual-text");
const importButton = byId("import-translation");
const cancelButton = byId("cancel");
const insertButton = byId("insert-translation");
const firstField = byId("first-number");
const status = byId("status");
const applyButton = byId("apply-type");
const major = parseInt(host?.version, 10) || parseInt(app.version, 10);
const mac = /^(darwin|mac)/i.test(platform());
function createEngine() {
  if (major < 26 || (!major && parseInt(versions?.uxp, 10) < 8)) return makeCompatibilityBridge(mac);
  const view = document.createElement("webview");
  view.id = "engine";
  view.setAttribute("width", "1px");
  view.setAttribute("height", "1px");
  const bridge = makeBridge(view, mac);
  view.setAttribute("src", "plugin:/engine.html");
  document.body.appendChild(view);
  return bridge;
}
const bridge = createEngine();
const templates = setupTemplates(showStatus, applySelectedType, perform);
const commands = new Map();

// Keyboard and pointer activation share the same state checks and handlers.
function bindCommand(button, run) {
  function activate() {
    if (button.disabled || button.hidden || byId("workspace").hidden) return;
    return run();
  }
  button.addEventListener("click", activate);
  commands.set(button.id, { button, activate });
}
// Windows uses one native filter per entry and adds "*." to the first suffix.
const translationTypes = platform().startsWith("win") ? ["txt;*.docx"] : ["txt", "docx"];
let translation = null;
let importSequence = 0;
let editedFirstOn = null;
let running = false;
let scanController;
let previewDocument;
let layerTypes = {};
let manual;

const showRecognized = phraseList(byId("recognized"), byId("recognized-scroll"),
  () => !running && !manual, (existing, from, to) => perform(async () => {
    const doc = requireDocument(previewDocument);
    const sorted = [...existing];
    const [item] = sorted.splice(from, 1);
    sorted.splice(to, 0, item);
    const saved = await addNumbers(doc, numberSpots(sorted, firstFor(doc, existing)), existing);
    showStatus("Реплика №" + item.number + " → №" + saved[to].number);
    showRecognized(saved, to);
  }));

function clearManual() {
  manual = null;
  byId("manual-entry").hidden = true;
  byId("add-manual").textContent = "Добавить";
  manualText.value = "";
}

function refreshPreview(doc, force = false) {
  const changed = doc?.id !== previewDocument?.id;
  if (!force && !changed) return;
  previewDocument = doc ? { id: doc.id, width: doc.width, height: doc.height } : null;
  if (changed) {
    clearManual();
    layerTypes = {};
    showRecognized([]);
    if (!running) showStatus(doc ? (translation?.name ?? "") : "Откройте страницу в Photoshop.");
  }
  if (!doc) return;
  const current = previewDocument;
  documentPreview(doc).then(preview => {
    if (previewDocument !== current || running) return;
    showRecognized(preview.guides);
    if (preview.guides.length && editedFirstOn !== doc.id) firstField.value = String(preview.guides[0].number);
    layerTypes = preview.layerTypes;
    showSelection(doc);
  }).catch(error => console.error(error));
}

function showSelection(doc) {
  const layers = selectedTextLayers(doc);
  const selected = byId("selection");
  applyButton.disabled = running || Boolean(manual) || !layers.length;
  if (!layers.length) {
    selected.textContent = "Выделите текстовые слои в Photoshop.";
    return;
  }
  const labels = new Set(layers.map(layer => layerTypes[layer.id]?.label));
  const label = labels.size === 1 ? layerTypes[layers[0].id]?.label : "Разные типы";
  selected.textContent = "Выделено текстов · " + layers.length + (label ? "\nСейчас · " + label : "");
}

function showStatus(message, isError = false) {
  status.textContent = message;
  status.hidden = !message;
  status.setAttribute("data-error", String(isError));
}

function firstNumber() {
  const value = Number(firstField.value);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PHRASE_NUMBER) {
    throw new Error("Первый номер должен быть от 1 до 99999.");
  }
  return value;
}

function firstFor(doc, saved) {
  if (saved.length && editedFirstOn !== doc.id) firstField.value = String(saved[0].number);
  return firstNumber();
}

function refresh() {
  const hasDocument = app.documents.length > 0;
  const doc = hasDocument ? app.activeDocument : null;
  refreshPreview(doc);
  if (!running) showSelection(doc);
  else applyButton.disabled = true;
  templates.setBusy(running || Boolean(manual));
  byId("settings-toggle").setAttribute("aria-disabled", String(running || Boolean(manual)));
  for (const id of ["reply-color", "language"]) {
    byId(id).disabled = running || Boolean(manual);
  }
  scanButton.disabled = running || !hasDocument || Boolean(manual);
  preciseButton.disabled = scanButton.disabled;
  importButton.disabled = running || Boolean(manual);
  insertButton.disabled = running || !hasDocument || !translation || Boolean(manual);
  byId("add-manual").disabled = byId("cancel-manual").disabled = manualText.disabled = running;
  insertButton.title = translation?.name ?? "Выберите файл перевода.";
  firstField.disabled = running;
  cancelButton.hidden = !scanController;
}

async function perform(task) {
  if (running) return;
  try {
    running = true;
    refresh();
    await task();
  } catch (error) {
    if (error.name === "AbortError") showStatus("Сканирование отменено.");
    else {
      showStatus(error.message || String(error), true);
      console.error(error);
    }
  } finally {
    running = false;
    refresh();
  }
}

async function recognize(doc, area = null) {
  const { id, width, height } = doc;
  const controller = scanControllerForHost();
  scanController = controller;
  refresh();
  try {
    const language = byId("language").value || "kor";
    const { spots, ocrError } = await scanDocument(doc, bridge, language, controller.signal, showStatus, area);
    controller.signal.throwIfAborted();
    requireDocument({ id, width, height });
    return { spots, ocrError };
  } finally {
    scanController = null;
    refresh();
  }
}

bindCommand(scanButton, () => perform(async () => {
  const doc = requireDocument();
  const first = firstFor(doc, await numberedGuides(doc));
  const scan = await recognize(doc);
  if (!scan.spots.length) {
    if (scan.ocrError) throw new Error("OCR не завершилось. Повторите распознавание.");
    showStatus("Текст на странице не найден.");
    return;
  }
  showStatus("Нумеруем баблы…");
  const saved = await addNumbers(doc, numberSpots(scan.spots, first));
  showRecognized(saved);
  showStatus("Пронумеровано баблов · " + saved.length
    + (scan.ocrError ? ". Часть страницы не распознана." : ""));
}));

bindCommand(cancelButton, () => scanController?.abort());

async function appendSpot(doc, existing, spot) {
  const duplicate = existing.find(guide => overlapRatio(guide.ink ?? guide.box, spot.ink) > .65);
  if (duplicate) throw new Error("Здесь уже есть реплика №" + duplicate.number + ".");
  const numbered = numberSpots([...existing, spot], firstFor(doc, existing));
  const saved = await addNumbers(doc, numbered, existing);
  clearManual();
  showStatus("Добавлена реплика №" + saved[saved.length - 1].number + ". Перетащите её на нужное место.");
  showRecognized(saved, saved.length - 1);
  const list = byId("recognized-scroll");
  const panel = byId("workspace");
  list.scrollTop = list.scrollHeight;
  const below = list.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom;
  if (below > 0) panel.scrollTop += below;
}

bindCommand(preciseButton, () => perform(async () => {
  const doc = requireDocument();
  const area = await selectionArea(doc);
  const { id, width, height } = doc;
  const existing = await numberedGuides(doc);
  firstFor(doc, existing);
  // Only offer to merge if the selection contains the original lines. A
  // small selection inside a large balloon must not count as full coverage.
  const parts = existing.filter(guide => {
    const ink = guide.ink ?? guide.box;
    const w = Math.max(0, Math.min(ink.x + ink.width, area.x + area.width) - Math.max(ink.x, area.x));
    const h = Math.max(0, Math.min(ink.y + ink.height, area.y + area.height) - Math.max(ink.y, area.y));
    return w * h >= .82 * ink.width * ink.height;
  });
  const { spots } = await recognize(doc, area);
  const merge = parts.length > 1;
  if (!merge && spots.length) return appendSpot(doc, existing, spots[0]);
  manual = { area, existing, document: { id, width, height }, parts: merge ? parts : null };
  byId("manual-entry").hidden = false;
  if (merge) {
    const previous = parts.map(guide => guide.original).join("\n");
    const found = spots[0]?.original;
    manualText.value = found && found.replace(/\s/g,"").length >= previous.replace(/\s/g,"").length
      ? found : previous;
    byId("add-manual").textContent = "Объединить";
    showStatus("Выделены реплики № " + parts.map(guide => guide.number).join(", ") + ". Проверьте текст перед объединением.");
  } else showStatus("OCR не прочитал выделение. Введите фразу вручную.");
  setTimeout(() => { if (manual) manualText.focus(); }, 0);
}));

byId("add-manual").addEventListener("click", () => perform(async () => {
  if (!manual) return;
  const original = manualText.value.trim();
  if (!original) throw new Error("Введите текст реплики.");
  const { area, existing, parts } = manual;
  if (parts) {
    const doc = requireDocument(manual.document);
    const index = existing.indexOf(parts[0]);
    const combined = { ...parts[0], original, box: area, ink: unionRects(parts.map(guide => guide.ink ?? guide.box)),
      firstWord: parts.find(guide => guide.firstWord)?.firstWord };
    const next = existing.filter(guide => !parts.includes(guide));
    next.splice(index, 0, combined);
    const saved = await addNumbers(doc, numberSpots(next, firstFor(doc, existing)), existing);
    clearManual();
    showRecognized(saved, index);
    showStatus("Объединено в реплику №" + saved[index].number + ". Нажмите «Вставить текст», чтобы обновить перевод.");
    return;
  }
  await appendSpot(requireDocument(manual.document), existing, {
    original, box: area, ink: area, recommendedSize: Math.min(area.height * .68, area.width * .22),
  });
}));

byId("cancel-manual").addEventListener("click", () => {
  clearManual();
  showStatus("");
  refresh();
});

async function prepareInsertion(doc, style) {
  const { guides: existing, layouts } = await insertionGuides(doc, templates.fontMap(), style);
  if (!existing.length) throw new Error("Сначала распознайте эту страницу, чтобы пронумеровать баблы.");
  const first = firstFor(doc, existing);
  const pending = existing.every((guide, index) => guide.number === first + index) ? null : numberSpots(existing, first);
  const guides = (pending ?? existing).map(guide => ({ ...guide, layoutStyle: layouts.get(guide.labelId) }));
  return { existing, guides, pending };
}

bindCommand(importButton, () => perform(async () => {
  const file = await storage.localFileSystem.getFileForOpening({ types: translationTypes });
  if (!file) return;
  const name = file.name.toLowerCase();
  if (!name.endsWith(".txt") && !name.endsWith(".docx")) throw new Error("Выберите файл TXT или DOCX.");
  const info = await file.getMetadata();
  const limit = name.endsWith(".docx") ? 24_000_000 : 2_000_000;
  if (info.size > limit) throw new Error("Размер файла превышает " + limit / 1_000_000 + " МБ.");
  showStatus("Читаем файл перевода…");
  const bytes = new Uint8Array(await file.read({ format: storage.formats.binary }));
  const token = ++importSequence;
  const count = await bridge.request("validate-translation", { name: file.name, token }, bytes);
  translation = { name: file.name, bytes, token };
  showStatus("Загружено реплик · " + count);
}));

bindCommand(insertButton, () => perform(async () => {
  if (!translation) throw new Error("Сначала импортируйте файл TXT или DOCX.");
  const doc = requireDocument();
  const current = { id: doc.id, width: doc.width, height: doc.height };
  const style = templates.insertion();
  const numbering = await prepareInsertion(doc, style);
  const { guides } = numbering;
  showStatus("Готовим текст к вставке…");
  const request = {
    name: translation.name, token: translation.token, style, resolution: doc.resolution || 72,
    guides: guides.map(({ number, box, firstWord, recommendedSize, layoutStyle }) =>
      ({ number, box, firstWord, recommendedSize, layoutStyle })),
  };
  async function layout(referenceSize) {
    const data = referenceSize == null ? request : { ...request, referenceSize };
    const result = await bridge.request("read-translation", data);
    // A reloaded WebView has lost its parsed document. Restore it without another file picker.
    return result.needsFile ? bridge.request("read-translation", data, translation.bytes) : result;
  }
  const { lettering, withoutText, otherLines } = await layout();
  if (!lettering.length) throw new Error("В файле нет перевода для баблов " + numberLabel(guides[0].number)
    + "–" + numberLabel(guides[guides.length - 1].number) + ".");
  requireDocument(current);
  const placed = await placeTranslation(doc, lettering, style, numbering, layout, templates.fontMap());
  layerTypes = placed.layerTypes;
  if (numbering.pending) showRecognized(numbering.pending);
  showStatus("Вставлено реплик · " + lettering.length
    + (withoutText ? " · Без перевода · " + withoutText : "")
    + (otherLines ? " · Строки вне страницы · " + otherLines : "")
    + (placed.overflow.length ? "\nПроверьте границы текста в бабблах № " + placed.overflow.join(", ") : "")
    + (placed.created && style.missing ? "\n" + templates.fontMessage(style) : ""));
}));

function applySelectedType({ keepColor = false } = {}) {
  if (manual || applyButton.disabled) return;
  return perform(() => assignSelectedType(keepColor));
}

async function assignSelectedType(keepColor) {
  const doc = requireDocument();
  const style = templates.selected();
  const result = await assignType(doc, style, { keepColor });
  layerTypes = result.layerTypes;
  showStatus("Назначено «" + style.label + "» · " + result.count
    + (style.missing ? "\n" + templates.fontMessage(style) : ""));
}
bindCommand(applyButton, applySelectedType);
setupShortcuts(commands, templates, showStatus, mac);

firstField.addEventListener("input", () => {
  editedFirstOn = app.documents.length ? app.activeDocument.id : null;
  refresh();
});
function updateDocument() {
  if (!running && app.documents.length) refreshPreview(app.activeDocument, true);
}

entrypoints.setup({
  plugin: { destroy: () => bridge.close?.() },
  panels: { "ilin-ocr": { show: refresh } },
});
action.addNotificationListener(["open", "close", "select"], refresh);
let historyTimer;
action.addNotificationListener(["historyStateChanged"], () => {
  clearTimeout(historyTimer);
  if (!running) historyTimer = setTimeout(updateDocument, 250);
});
refresh();
