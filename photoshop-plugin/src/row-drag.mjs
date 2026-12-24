// One gesture owns a fixed list of sibling rows. In UXP, pointer capture
// keeps the gesture alive while its scroll container moves under the mouse.
export function rowDrag(viewport, canMove) {
  let rows;
  let drag;
  let timer;

  function stop() {
    clearTimeout(timer);
    if (!drag) return;
    const { from, to, id } = drag;
    drag = null;
    rows[from].removeAttribute("data-dragging");
    rows[to].removeAttribute("data-drop");
    if (rows[from].hasPointerCapture?.(id)) rows[from].releasePointerCapture(id);
    rows = null;
  }

  function pointAt(y) {
    const { from, to } = drag;
    let low = 0, high = rows.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      // Compare against the remaining rows, leaving a little tolerance for a
      // drop right on the middle of the neighboring phrase in either direction.
      const index = mid < from ? mid : mid + 1;
      const rect = rows[index].getBoundingClientRect();
      const threshold = rect.top + (rect.bottom - rect.top) * (index < from ? .6 : .4);
      if (threshold < y) low = mid + 1;
      else high = mid;
    }
    if (low === to) return;
    rows[to].removeAttribute("data-drop");
    drag.to = low;
    if (low !== from) rows[low].setAttribute("data-drop", low < from ? "before" : "after");
  }

  function follow() {
    clearTimeout(timer);
    if (!drag?.active) return;
    const bounds = viewport.getBoundingClientRect();
    const panel = document.getElementById("workspace").getBoundingClientRect();
    const top = Math.max(bounds.top, panel.top);
    const bottom = Math.min(bounds.bottom, panel.bottom);
    const y = drag.y;
    pointAt(y);
    const step = y < top + 15 ? -8 : y > bottom - 15 ? 8 : 0;
    if (!step) return;
    const current = viewport.scrollTop;
    viewport.scrollTop = Math.max(0, current + step);
    if (viewport.scrollTop !== current) timer = setTimeout(follow, 35);
  }

  function begin(event, items, index, move) {
    if (event.button !== 0 || items.length < 2 || !canMove()) return;
    stop();
    event.preventDefault();
    rows = items;
    drag = { move, from: index, to: index, start: event.clientY, id: event.pointerId };
    rows[index].setPointerCapture?.(event.pointerId);
  }

  document.addEventListener("pointermove", event => {
    if (!drag || event.pointerId !== drag.id) return;
    if (!drag.active && Math.abs(event.clientY - drag.start) < 4) return;
    drag.active = true;
    rows[drag.from].setAttribute("data-dragging", "true");
    drag.y = event.clientY;
    follow();
  }, true);

  document.addEventListener("pointerup", event => {
    if (!drag || event.pointerId !== drag.id) return;
    if (drag.active) pointAt(event.clientY);
    const { from, to, move } = drag;
    stop();
    if (from !== to && canMove()) move(from, to);
  }, true);
  document.addEventListener("pointercancel", stop, true);
  document.addEventListener("keydown", event => { if (event.key === "Escape") stop(); });
  window.addEventListener("blur", stop);

  return { begin, stop };
}
