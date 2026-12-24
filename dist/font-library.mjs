import { assets, loadScript } from "./assets.mjs";
import { FACES } from "./typography.mjs";

const maxFontSize = 8 * 1024 * 1024;
const registered = new Map();
let databasePromise;

const alias = id => "BabbleFont-" + id;
const cleanName = name => name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function listTables(view) {
  const signature = view.getUint32(0);
  if (signature !== 0x00010000 && signature !== 0x4f54544f && signature !== 0x74727565) {
    throw new Error("Выберите шрифт TTF или OTF.");
  }
  const tables = new Map();
  const count = view.getUint16(4);
  for (let index = 0; index < count; index += 1) {
    const at = 12 + index * 16;
    const tag = String.fromCharCode(...new Uint8Array(view.buffer, at, 4));
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length <= view.byteLength) tables.set(tag, new DataView(view.buffer, offset, length));
  }
  return tables;
}

function fontNames(table) {
  const names = new Map();
  const count = table.getUint16(2);
  const storage = table.getUint16(4);
  for (let index = 0; index < count; index += 1) {
    const at = 6 + index * 12;
    const platform = table.getUint16(at);
    if (platform !== 0 && platform !== 1 && platform !== 3) continue;
    const language = table.getUint16(at + 4);
    const id = table.getUint16(at + 6);
    if (![1, 2, 4, 6, 16, 17].includes(id)) continue;
    const length = table.getUint16(at + 8);
    const start = storage + table.getUint16(at + 10);
    if (start + length > table.byteLength) continue;
    const data = new Uint8Array(table.buffer, table.byteOffset + start, length);
    const value = new TextDecoder(platform === 1 ? "macintosh" : "utf-16be").decode(data).replace(/\0/gu, "").trim();
    const priority = platform === 3 && language === 0x0409 ? 3 : platform === 0 || platform === 3 ? 2 : 1;
    if (value && (!names.has(id) || priority > names.get(id).priority)) names.set(id, { value, priority });
  }
  return new Map([...names].map(([id, entry]) => [id, entry.value]));
}

function cyrillicCoverage(table) {
  if (!table) return null;
  const chars = [0x401, ...Array.from({ length: 64 }, (_, i) => 0x410 + i), 0x451];
  const available = new Set();
  const count = table.getUint16(2);
  const seen = new Set();
  for (let index = 0; index < count; index += 1) {
    const at = 4 + index * 8;
    const platform = table.getUint16(at);
    const encoding = table.getUint16(at + 2);
    if (platform !== 0 && (platform !== 3 || (encoding !== 1 && encoding !== 10))) continue;
    const start = table.getUint32(at + 4);
    if (seen.has(start) || start + 16 > table.byteLength) continue;
    seen.add(start);
    const format = table.getUint16(start);
    if (format === 12) {
      const countGroups = table.getUint32(start + 12);
      const limit = Math.min(table.byteLength, start + table.getUint32(start + 4));
      for (let group = 0; group < countGroups && start + 28 + group * 12 <= limit; group += 1) {
        const offset = start + 16 + group * 12;
        const low = table.getUint32(offset);
        const high = table.getUint32(offset + 4);
        const first = table.getUint32(offset + 8);
        for (const ch of chars) {
          if (ch >= low && ch <= high && first + ch - low > 0) available.add(ch);
        }
      }
    }
    if (format === 4) {
      const segments = table.getUint16(start + 6) / 2;
      const limit = Math.min(table.byteLength, start + table.getUint16(start + 2));
      if (!Number.isInteger(segments) || start + 16 + segments * 8 > limit) continue;
      for (let segment = 0; segment < segments; segment += 1) {
        const low = table.getUint16(start + 16 + segments * 2 + segment * 2);
        const high = table.getUint16(start + 14 + segment * 2);
        const delta = table.getInt16(start + 16 + segments * 4 + segment * 2);
        const word = start + 16 + segments * 6 + segment * 2;
        const range = table.getUint16(word);
        for (const ch of chars) {
          if (ch < low || ch > high) continue;
          const pointer = word + range + (ch - low) * 2;
          const glyph = range ? (pointer + 2 <= limit ? table.getUint16(pointer) : 0) : ch;
          if (glyph && ((glyph + delta) & 0xffff)) available.add(ch);
        }
      }
    }
  }
  return available.size === chars.length;
}

export function inspectFont(bytes) {
  try {
    const tables = listTables(new DataView(bytes));
    const names = fontNames(tables.get("name"));
    const style = (names.get(17) ?? names.get(2) ?? "").toLowerCase();
    const metrics = tables.get("OS/2");
    const weight = metrics?.byteLength >= 6 ? metrics.getUint16(4) : 0;
    const italic = metrics?.byteLength >= 64 && (metrics.getUint16(62) & 1);
    return {
      names: [...names.values()],
      fullName: names.get(4) ?? names.get(16) ?? names.get(1) ?? "",
      postscript: names.get(6) ?? "",
      bold: weight >= 650 || /bold|black|heavy/u.test(style),
      italic: Boolean(italic) || /italic|oblique/u.test(style),
      cyrillic: cyrillicCoverage(tables.get("cmap")),
    };
  } catch {
    throw new Error("Не удалось прочитать файл шрифта TTF или OTF.");
  }
}

function matchingSlot(name, info) {
  const keys = [name.replace(/\.(?:ttf|otf)$/iu, ""), ...info.names].map(cleanName);
  return Object.keys(FACES).find(id => {
    if ((id === "jakob" && !info.bold) || (id === "jakobRegular" && info.bold)) return false;
    const face = FACES[id];
    const candidates = [face.name, face.psd, ...face.local, ...(id === "jakob" ? ["JakobCTT"] : [])].map(cleanName);
    return keys.some(key => candidates.includes(key) || candidates.includes(key.replace(/(?:regular|medium|italic|bold|normal)$/u, "")));
  });
}

function openDatabase() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  if (!databasePromise) databasePromise = new Promise(resolve => {
    const request = indexedDB.open("babble-fonts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files", { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => resolve(null);
  }).catch(() => null);
  return databasePromise;
}

async function savedFiles() {
  const database = await openDatabase();
  if (!database) return [];
  return new Promise(resolve => {
    const request = database.transaction("files", "readonly").objectStore("files").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve([]);
  }).catch(() => []);
}

async function remember(file) {
  const database = await openDatabase();
  if (!database) return false;
  return new Promise(resolve => {
    const transaction = database.transaction("files", "readwrite");
    transaction.oncomplete = () => resolve(true);
    transaction.onerror = transaction.onabort = () => resolve(false);
    transaction.objectStore("files").put(file);
  }).catch(() => false);
}

function install(id, face, details) {
  const previous = registered.get(id);
  if (previous) document.fonts.delete(previous.face);
  document.fonts.add(face);
  const entry = { ...details, face };
  registered.set(id, entry);
  return entry;
}

async function loadBinary(id, name, bytes, info, source, onlyIfMissing = false) {
  const face = new FontFace(alias(id), bytes, { weight: info.bold ? "700" : "400", style: info.italic ? "italic" : "normal" });
  await face.load();
  if (onlyIfMissing && registered.has(id)) return null;
  return install(id, face, { name, info, source });
}

export async function restoreFonts(onLoaded) {
  if (typeof globalThis.FontFace !== "function" || !document.fonts?.add) return;
  const saved = await savedFiles();
  await Promise.allSettled(saved.filter(file => FACES[file.id] || file.id.startsWith("custom-")).map(async file => {
    const entry = await loadBinary(file.id, file.name, file.bytes, inspectFont(file.bytes), "saved", true);
    if (entry) onLoaded(file.id);
  }));

  await Promise.allSettled(Object.entries(FACES).map(async ([id, definition]) => {
    if (registered.has(id)) return;
    try {
      const response = await fetch(new URL("lettering/" + definition.asset, assets));
      if (response.ok) {
        const bytes = await response.arrayBuffer();
        const entry = await loadBinary(id, definition.asset, bytes, inspectFont(bytes), "bundled", true);
        if (entry) onLoaded(id);
      }
    } catch (error) {
      console.warn("Не удалось подключить шрифт из набора", definition.name, error);
    }
    if (registered.has(id)) return;
    const sources = definition.local.map(name => "local(" + JSON.stringify(name) + ")").join(", ");
    const face = new FontFace(alias(id), sources, { weight: definition.bold ? "700" : "400" });
    await face.load();
    if (registered.has(id)) return;
    install(id, face, { source: "system", info: { bold: Boolean(definition.bold), italic: false, cyrillic: null } });
    onLoaded(id);
  }));
}

function unpackFontFiles(file, bytes) {
  if (!/\.zip$/iu.test(file.name)) return [{ name: file.name, bytes }];
  let count = 0;
  let expandedSize = 0;
  const entries = globalThis.fflate.unzipSync(new Uint8Array(bytes), { filter(entry) {
    const name = entry.name.split(/[\\/]/u).at(-1);
    if (name.startsWith("._") || !/\.(?:ttf|otf)$/iu.test(name) || entry.originalSize > maxFontSize) return false;
    count += 1;
    expandedSize += entry.originalSize;
    if (count > 32 || expandedSize > maxFontSize * 4) throw new Error("Архив шрифтов слишком большой.");
    return true;
  } });
  return Object.entries(entries).map(([name, data]) => ({
    name: name.split(/[\\/]/u).at(-1),
    bytes: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  }));
}

export async function importFonts(files, requestedId, onLoaded) {
  const report = { count: 0, errors: [], sessions: 0 };
  if (typeof globalThis.FontFace !== "function" || !document.fonts?.add) {
    report.errors.push("В этом браузере загрузка шрифтов недоступна.");
    return report;
  }
  for (const file of files) {
    try {
      const archive = /\.zip$/iu.test(file.name);
      if (file.size > (archive ? maxFontSize * 4 : maxFontSize)) throw new Error("Файл слишком большой.");
      if (archive && requestedId) throw new Error("Для одной гарнитуры выберите TTF или OTF.");
      if (archive) await loadScript("vendor/fflate.js");
      const unpacked = unpackFontFiles(file, await file.arrayBuffer());
      if (!unpacked.length) throw new Error("В архиве нет шрифтов TTF или OTF.");
      for (const candidate of unpacked) {
        try {
          const info = inspectFont(candidate.bytes);
          const id = requestedId ?? matchingSlot(candidate.name, info)
            ?? "custom-" + cleanName(info.postscript || info.fullName || candidate.name);
          if (!requestedId && FACES[id]?.bold && registered.get(id)?.info.bold && !info.bold) continue;
          const entry = await loadBinary(id, candidate.name, candidate.bytes, info, "session");
          if (await remember({ id, ...candidate })) entry.source = "saved";
          else report.sessions += 1;
          report.count += 1;
          onLoaded(id);
        } catch (error) {
          report.errors.push(candidate.name + " — " + error.message);
        }
      }
    } catch (error) {
      report.errors.push(file.name + " — " + error.message);
    }
  }
  return report;
}

export function fontFor(id) {
  const entry = registered.get(id);
  const definition = FACES[id] ?? { ...FACES.acme, name: entry?.info.fullName || entry?.name || FACES.acme.name };
  const exactWeight = definition.bold || entry?.info.bold ? 700 : 400;
  const fauxBold = Boolean(entry && definition.bold && !entry.info.bold);
  return {
    name: definition.name,
    displayedName: entry ? (fauxBold ? definition.name : entry.info.fullName || definition.name)
      : definition.fallback.split(",")[0].trim().replaceAll('"', "").replace(/^Balsamiq$/u, "Balsamiq Sans"),
    css: entry ? alias(id) + ", " + definition.fallback : definition.fallback,
    psd: entry?.info.postscript || definition.psd,
    weight: entry ? exactWeight : definition.fallbackWeight,
    style: entry ? entry.info.italic ? "italic" : "normal" : definition.fallbackStyle ?? "normal",
    fauxBold,
    source: entry?.source ?? "missing",
    file: entry?.name ?? "",
    cyrillic: entry?.info.cyrillic ?? null,
  };
}

export function availableFontIds() {
  return [...Object.keys(FACES), ...[...registered.keys()].filter(id => id.startsWith("custom-"))];
}
