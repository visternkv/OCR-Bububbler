import { FACES, HORIZONTAL_SCALE, TITLE_TEMPLATES, TYPES } from "../../dist/typography.mjs";

export const positionCount = 10;

const builtins = { base: { label: "Стандартный", types: TYPES }, ...TITLE_TEMPLATES };

// Photoshop needs the PostScript face name, including the particular weight and slant.
export const presets = Object.entries(builtins).map(([id, template]) => ({
  id,
  label: template.label,
  initial: "dialogue",
  autoSize: template.autoSize,
  types: Object.entries(template.types).map(([key, type]) => ({
    id: key,
    label: type.label,
    font: FACES[type.font].psd,
    width: type.width ?? template.character?.width ?? HORIZONTAL_SCALE * 100,
    height: 100,
    tracking: 0,
    size: null,
    leading: null,
    bold: false,
    italic: false,
    upper: type.caps === "upper",
    color: "#000000",
    colors: type.fillColors,
  })),
}));

const key = "ilin.lettering.templates.v1";
const clean = name => name.toLowerCase().replace(/[\s._'-]/gu, "");

export function availableTemplates() {
  let saved;
  try {
    saved = JSON.parse(window.localStorage.getItem(key) || "null");
  } catch {
    // Storage may be empty or unavailable on first launch.
  }
  const templates = new Map(presets.map(template => [template.id, template]));
  const savedTemplates = Array.isArray(saved?.templates) ? saved.templates : [];
  for (const template of savedTemplates) {
    if (template?.label && Array.isArray(template.types) && template.types.some(type => type.id === template.initial)) {
      templates.set(template.id, template);
    }
  }
  const active = templates.get(saved?.active) ?? presets[0];
  // On the first upgrade take the last active project. Null means that
  // the user has explicitly unpinned the project, including after deletion.
  const pinned = saved?.pinned === undefined ? active.id : templates.has(saved.pinned) ? saved.pinned : null;
  return { templates, active, pinned };
}

export function saveTemplates(templates, active, pinned) {
  const edited = Array.from(templates.values()).filter(template => !presets.includes(template));
  try {
    window.localStorage.setItem(key, JSON.stringify({ active: active.id, pinned, templates: edited }));
  } catch {
    throw new Error("Photoshop не смог сохранить шаблоны. Проверьте доступ к данным плагина.");
  }
}

export function fontCatalog(fonts) {
  const faces = Array.from(fonts, face => ({
    name: face.postScriptName,
    family: face.family,
    label: face.name || face.postScriptName,
    style: face.style || "",
  })).filter(face => face.name).sort((a, b) => a.label.localeCompare(b.label));
  const byName = new Map(faces.map(face => [face.name, face]));
  const byAlias = new Map();
  for (const face of faces) {
    byAlias.set(clean(face.label), face);
    byAlias.set(clean(face.name), face);
  }
  for (const face of Object.values(FACES)) {
    if (byName.has(face.psd)) continue;
    const match = face.local.map(name => byAlias.get(clean(name))).find(Boolean);
    if (match) byName.set(face.psd, match);
  }
  const fallback = byName.get("ArialMT") ?? byName.get("MyriadPro-Regular") ?? faces[0]
    ?? { name: "MyriadPro-Regular", family: "Arial", label: "Myriad Pro", style: "" };
  return { faces, byName, fallback };
}

export function resolveType(template, id, catalog) {
  const type = template.types.find(type => type.id === id);
  if (!type) throw new Error("Выберите тип реплики.");
  const installed = catalog.byName.get(type.font);
  const font = installed ?? catalog.fallback;
  return {
    template: template.id,
    type: type.id,
    label: type.label,
    font,
    missing: installed ? "" : type.font,
    character: type,
    autoSize: template.autoSize,
  };
}

// Word contributes weight only. Keep the project's font family, slope and
// width variant. Synthetic bold is the fallback for single-face comic fonts.
export function weightFaces(font, fonts) {
  const name = face => face.style || face.name.split("-").pop();
  const heavy = face => /bold|heavy|black|жирн|полужирн/iu.test(name(face));
  const slope = face => /italic|oblique|курсив/iu.test(name(face));
  const width = face => /condensed|narrow|compressed|extended|expanded|узкий/iu.exec(name(face))?.[0].toLowerCase();
  const variants = Array.from(fonts.values()).filter(face => font.family && face.family === font.family
    && slope(face) === slope(font) && width(face) === width(font));
  return [false, true].map(bold => {
    const matches = variants.filter(face => heavy(face) === bold);
    const preferred = bold ? /^(bold|полужирный|жирный)( italic| курсив)?$/iu
      : /^(regular|normal|book|roman|italic|обычный|курсив)$/iu;
    const face = heavy(font) === bold ? font : matches.find(candidate => preferred.test(name(candidate))) ?? matches[0] ?? font;
    return { font: face.name, fauxBold: bold && !heavy(face) };
  });
}
