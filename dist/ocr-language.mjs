const profiles = {
  auto: { horizontal: "kor+eng+rus", vertical: "kor_vert" },
  kor: { horizontal: "kor", vertical: "kor_vert" },
  eng: { horizontal: "eng" },
  rus: { horizontal: "rus" },
  jpn: { horizontal: "jpn", vertical: "jpn_vert" },
  chi_sim: { horizontal: "chi_sim", vertical: "chi_sim_vert" },
  chi_tra: { horizontal: "chi_tra", vertical: "chi_tra_vert" },
};

export function ocrProfile(language) {
  return Object.hasOwn(profiles, language) ? profiles[language] : profiles.auto;
}

export const hasWrittenText = text => /[\p{L}\p{N}]/u.test(text);
export const readingKey = text => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
export const characterCount = text => [...readingKey(text)].length;
export const isSingleDigit = text => /^\p{Nd}$/u.test(readingKey(text));

export function repeatedOrnamentReading(text) {
  // OCR often reads rows of beads or stitches as visually similar zeroes or strokes.
  const key = readingKey(text).replace(/[oоο〇]/gu, "0").replace(/[ilіı]/gu, "1");
  if (/^(?:0{4,}|1{4,})$/u.test(key)) return true;
  if (key.length < 8) return false;
  const loops = key.match(/0/gu)?.length ?? 0;
  const strokes = key.match(/1/gu)?.length ?? 0;
  return Math.max(loops, strokes) >= key.length * .8;
}
