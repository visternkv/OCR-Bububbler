import { storage } from "uxp";

export const numberFields = {
  size: ["Кегль", .01, 1296],
  leading: ["Интерлиньяж", .01, 4999.99],
  width: ["Ширина", 1, 1000],
  height: ["Высота", 1, 1000],
  tracking: ["Трекинг", -1000, 1000],
};

export function newId() {
  return "custom-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

const format = "ilin.ocr.projects.v1";
const json = { types: ["json"] };

export async function exportProject(templates, project) {
  const name = "OCR-Bububbler - " + project.label.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_") + ".json";
  const file = await storage.localFileSystem.getFileForSaving(name, json);
  if (!file) return;
  // Parent references are local to the archive. No PSD, user paths or font files.
  const folders = [];
  const queue = [project];
  const indexes = new Map();
  for (const current of queue) {
    indexes.set(current.id, folders.length);
    folders.push({
      parent: indexes.get(current.parent) ?? null, label: current.label,
      autoSize: current.autoSize, initial: current.types.findIndex(t => t.id === current.initial),
      types: current.types.map(({ id, ...style }) => style),
    });
    for (const item of templates.values()) if (item.parent === current.id) queue.push(item);
  }
  await file.write(JSON.stringify({ format, folders }, null, 2));
  return folders.length;
}

function check(valid) {
  if (!valid) throw new Error("Выберите JSON папки, экспортированной из OCR-Bububbler.");
}

function text(value, max = 60) {
  check(typeof value === "string" && value.length <= max && value.trim().length && !/[\u0000-\u001f]/u.test(value));
  return value.trim();
}

function color(value) {
  check(/^#[\da-f]{6}$/iu.test(text(value, 7)));
  return value.toLowerCase();
}

function readStyle(raw) {
  check(raw && typeof raw === "object");
  const style = { id: newId(), label: text(raw.label), font: text(raw.font, 256), color: color(raw.color) };
  for (const [key, [, min, max]] of Object.entries(numberFields)) {
    const value = raw[key];
    if ((key === "size" || key === "leading") && value == null) style[key] = null;
    else {
      check(Number.isFinite(value) && value >= min && value <= max && (key !== "tracking" || Number.isInteger(value)));
      style[key] = value;
    }
  }
  for (const key of ["bold", "italic", "upper"]) style[key] = raw[key] === true;
  if (raw.colors) {
    const entries = Object.entries(raw.colors);
    check(entries.length > 0 && entries.length <= 256);
    style.colors = Object.fromEntries(entries.map(([hex, label]) => [color(hex), text(label)]));
  }
  return style;
}

export async function importProject(templates) {
  const file = await storage.localFileSystem.getFileForOpening(json);
  if (!file) return;
  if ((await file.getMetadata()).size > 4_000_000) throw new Error("Размер JSON превышает 4 МБ.");
  let data;
  try { data = JSON.parse((await file.read()).replace(/^\uFEFF/u, "")); } catch { check(false); }
  check(data?.format === format && Array.isArray(data.folders) && data.folders.length && data.folders.length <= 500);
  const names = new Set(Array.from(templates.values(), item => item.label.toLowerCase()));
  names.add("без папки");
  const folders = [];
  for (const raw of data.folders) {
    check(raw && Array.isArray(raw.types) && Number.isInteger(raw.initial) && raw.types[raw.initial]);
    // Every parent must precede its children. Imported IDs can never replace existing IDs.
    check(folders.length ? Number.isInteger(raw.parent) && folders[raw.parent] : raw.parent === null);
    const original = text(raw.label);
    let label = original, suffix = 1;
    while (names.has(label.toLowerCase())) label = original.slice(0, 52) + " (" + ++suffix + ")";
    names.add(label.toLowerCase());
    const types = raw.types.map(readStyle);
    check(new Set(types.map(t => t.label.toLowerCase())).size === types.length);
    const project = { id: newId(), parent: folders[raw.parent]?.id, label, types, initial: types[raw.initial].id };
    if (raw.autoSize) {
      const { min, max } = raw.autoSize;
      check(Number.isFinite(min) && Number.isFinite(max) && min > 0 && min <= max && max <= 1296);
      project.autoSize = { min, max };
    }
    folders.push(project);
  }
  return folders;
}
