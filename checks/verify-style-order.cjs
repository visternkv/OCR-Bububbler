const assert = require("node:assert/strict");

module.exports = async function verifyOrder(p, check, root) {
  const dog = p.locator('[data-project="dog"]');
  const star = dog.locator('[data-action="pin"]');
  const styles = dog.locator(".style-row");
  const order = () => styles.evaluateAll(items => items.map(el => el.getAttribute("data-style")));
  const numbers = () => styles.locator(".style-number").allTextContents();
  const state = () => p.evaluate(() => JSON.parse(localStorage.getItem("ilin.lettering.templates.v1")));
  await p.setViewportSize({width: 262, height: 860});
  await check(star, "Закрепить шаблон для горячих клавиш");
  await star.click();
  await check(star, "Открепить шаблон");
  assert.equal((await state()).pinned, "dog");
  assert.equal(await p.locator('[data-action="pin"][aria-pressed="true"]').count(), 1);
  await check(styles.first().locator(".style-grip"), "Перетащите стиль вверх или вниз внутри папки");
  const original = await order();
  assert.deepEqual(await numbers(), ["1","2","3","4","5","6"]);
  const move = async (from, to, cancel = false) => {
    await styles.nth(from).scrollIntoViewIfNeeded();
    const start = await styles.nth(from).locator(".style-grip").boundingBox();
    const end = await styles.nth(to).boundingBox();
    await p.mouse.move(start.x + 10, start.y + 12);
    await p.mouse.down();
    await p.mouse.move(start.x + 10, end.y + end.height / 2, { steps: 6 });
    if (cancel) await p.keyboard.press("Escape");
    await p.mouse.up();
  };
  await move(0, 2, true);
  assert.deepEqual(await order(),original);
  await move(0, 2);
  const expected = [original[1], original[2], original[0], ...original.slice(3)];
  assert.deepEqual(await order(),expected);
  assert.deepEqual(await numbers(),["1","2","3","4","5","6"]);
  const settings = await state();
  const changed = settings.templates.find(x=>x.id==="dog");
  assert.equal(changed.initial, "dialogue");
  assert.deepEqual(changed.types.map(t=>t.id), expected);
  if(process.env.ILIN_SCREENSHOTS) {
    await p.mouse.move(1,1);
    await p.screenshot({path:root+"order.png"});
  }
  await move(2, 0);
  assert.deepEqual(await order(), original);
  await star.click();
  assert.equal((await state()).pinned, null);
  await star.click();
  assert.equal((await state()).pinned, "dog");
  console.log("PASS: star toggle, drag in both directions, Esc, saved positions, stable default style");
};
