import { HORIZONTAL_SCALE, TITLE_TEMPLATES, typePresetFor } from "./typography.mjs";

export const characterDefaults = Object.freeze({
  font: "",
  leading: null,
  tracking: 0,
  kerning: "normal",
  width: HORIZONTAL_SCALE * 100,
  height: 100,
  shift: 0,
  caps: "normal",
  script: "normal",
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  verticalAlign: "center",
  opacity: 100,
});

export function characterDefaultsFor(spot, translation, template) {
  const title = TITLE_TEMPLATES[template];
  if (!title) return characterDefaults;
  const preset = typePresetFor(spot, translation, template);
  const defaults = { ...characterDefaults, ...title.character };
  return {
    ...defaults,
    width: title.fontWidths?.[spot.character?.font] ?? preset.width ?? defaults.width,
    caps: preset.caps ?? defaults.caps,
  };
}

export function characterFor(spot, translation = "", template = "") {
  return { ...characterDefaultsFor(spot, translation, template), ...spot.character };
}

export function setCharacterContext(context, style) {
  context.font = style.font;
  context.fontKerning = style.character?.kerning ?? "normal";
  context.letterSpacing = (style.letterSpacing ?? 0) + "px";
  context.fontVariantCaps = style.character?.caps === "small-caps" ? "small-caps" : "normal";
}

export function verticalPosition(align) {
  if (align === "top") return 0;
  if (align === "bottom") return 1;
  return .5;
}
