import assert from "node:assert/strict";
import { strokeHints, isInnerStroke } from "../dist/ocr-fragments.mjs";
import { rect } from "../dist/model.mjs";
import { baselineOffsets } from "../dist/ocr-lettering.mjs";

const page = rect(0, 0, 750, 443);
const word = rect(253, 165, 237, 112);
const dash = (ink, bounds) => ({ source: "ocr", original: "—", ink, confidence: 98, balloon: { bounds } });
const a = dash(rect(397, 205, 34, 8), rect(377, 195, 74, 29));
const b = dash(rect(385, 257, 42, 7), rect(366, 244, 80, 33));
assert.ok(isInnerStroke(a, word));
assert.ok(isInnerStroke(b, word));
assert.deepEqual(strokeHints([b, a], page, 1, 1), [rect(385, 205, 46, 59)]);
assert.deepEqual(strokeHints([b, a], rect(100, 50, 600, 350), .5, .5), [rect(142.5, 77.5, 23, 29.5)]);
for (const keep of [
  { ...a, source: "layer" }, { ...a, confidence: null }, { ...a, original: "네" },
  { ...a, balloon: { bounds: rect(210, 125, 360, 165) } },
  dash(rect(50, 205, 28, 7), rect(30, 190, 68, 37)),
]) {
  assert.equal(isInnerStroke(keep, word), false);
  assert.deepEqual(strokeHints([b, keep], page, 1, 1), []);
}
// A medium balloon fits the generous search area. The tighter recognized
// ink must still protect it even when the detector was asked for a retry.
const medium = { ...a, balloon: { bounds: rect(270, 170, 210, 100) } };
assert.equal(strokeHints([medium, b], page, 1, 1).length, 1);
assert.equal(isInnerStroke(medium, word), false);
const image = { width: 180, height: 40, data: new Uint8ClampedArray(180 * 40 * 4).fill(255) };
assert.equal(baselineOffsets(image), null);
for (let x = 10; x < 170; x += 3) {
  for (let y = 9; y <= 30; y++) image.data[(y * 180 + x) * 4] = 0;
}
assert.equal(baselineOffsets(image), null);
console.log("PASS: paired stroke hints, independent captions, layers, blank and straight lines");
