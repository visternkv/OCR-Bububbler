import assert from "node:assert/strict";
import { retryNearby } from "../photoshop-plugin/src/nearby-ocr.mjs";
import { rect } from "../dist/model.mjs";

const canvas = { width: 900, height: 1000 };
const signal = new AbortController().signal;
const spot = (original, box, extra = {}) => ({
  original, box, inkBoxes: [{ original, box }], source: "ocr", confidence: 94, ...extra,
});
const first = spot("그 개고생도", rect(315, 202, 275, 56));
const second = spot("이제 안녕이다!", rect(282, 273, 343, 56));
const dot = spot(".", rect(517, 284, 12, 9));
const other = spot("다음 문장", rect(330, 406, 220, 56));
const result = spot(first.original + "\n" + second.original, rect(265, 135, 380, 265), {
  inkBoxes: [...first.inkBoxes, ...second.inkBoxes],
});
for (const fragment of [dot, second]) {
  let calls = 0;
  const fixed = await retryNearby(canvas, [first, fragment, other], async box => {
    calls++;
    assert.ok(box.y <= 202 && box.y + box.height >= 329 && box.y + box.height < other.box.y);
    return [result];
  }, signal);
  assert.equal(calls, 1);
  assert.deepEqual(fixed.map(s => s.original).sort(), [result.original, other.original].sort());
}

// The same layout at two resolutions. Rims touch but the text does not
// belong to a single bubble. No local scan should run.
for (const factor of [.5, 1, 2]) {
  const box = (...numbers) => rect(...numbers.map(n => n * factor));
  const above = spot("안녕하세요", box(66, 79, 140, 32), {
    balloon: { closedContour:true, bounds:box(40, 36, 200, 80) },
  });
  const below = spot("누구세요", box(72, 121, 130, 32), {
    balloon: { closedContour:true, bounds:box(40, 116, 200, 80) },
  });
  let calls = 0;
  const pair = [above, below];
  const kept = await retryNearby(canvas, pair, () => { calls++; return []; }, signal);
  assert.equal(calls, 0);
  assert.deepEqual(kept, pair);
}

let calls = 0;
for (const next of [other, { ...second, source:"layer" }, { ...second, sharedBalloon:true }]) {
  const pair = [first, next];
  assert.deepEqual(await retryNearby(canvas, pair, () => { calls++; return []; }, signal), pair);
}
assert.equal(calls, 0);
for (const fresh of [[], [first], [first,second], [{...result,confidence:49}], [{...result,original:"다음 문장"}]]) {
  const pair = [first,second];
  assert.deepEqual(await retryNearby(canvas, pair, () => fresh, signal), pair);
}
const controller = new AbortController();
await assert.rejects(retryNearby(canvas,[first,second],async () => {
  controller.abort();
  return [result];
},controller.signal), {name:"AbortError"});
console.log("PASS: close rows, nearby real bubbles, layers, ambiguous retries and cancellation");
