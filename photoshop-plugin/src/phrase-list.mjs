import { rowDrag } from "./row-drag.mjs";
import { numberLabel } from "../../dist/model.mjs";

// UXP supports pointer capture. Keep a single row as the source until mouse-up,
// so dragging a multi-line phrase never splits it or changes the PSD mid-drag.
export function phraseList(list, viewport, canMove, onMove) {
  let guides = [];
  const rows = [];
  const { begin, stop } = rowDrag(viewport, canMove);
  const move = (from, to) => onMove(guides, from, to);

  return function show(next, focus = null) {
    if (rows.length && next.length === guides.length && next.every((guide, i) =>
      guide.labelId === guides[i].labelId && guide.number === guides[i].number && guide.original === guides[i].original)) {
      guides = next;
      return;
    }
    stop();
    const scroll = viewport.scrollTop;
    if (!rows.length || !next.length) {
      rows.length = 0;
      list.textContent = next.length ? "" : "Здесь появятся распознанные реплики.";
    }
    while (rows.length > next.length) list.removeChild(rows.pop());
    // Rows belong to positions. Update just the affected span on drag or append.
    for (const [index, guide] of next.entries()) {
      const previous = guides[index];
      let row = rows[index];
      if (!row) {
        row = document.createElement("div");
        row.className = "phrase";
        row.setAttribute("role", "listitem");
        row.title = "Удерживайте левую кнопку мыши и перетащите реплику";
        row.addEventListener("pointerdown", event => begin(event, rows, index, move));
        rows.push(row);
        list.appendChild(row);
      } else if (guide.number === previous?.number && guide.original === previous.original) continue;
      row.textContent = numberLabel(guide.number) + ". " + guide.original;
    }
    guides = next;
    viewport.scrollTop = focus == null ? 0 : scroll;
    if (focus != null && rows[focus]) {
      const row = rows[focus].getBoundingClientRect();
      const view = viewport.getBoundingClientRect();
      if (row.top < view.top) viewport.scrollTop += row.top - view.top;
      else if (row.bottom > view.bottom) viewport.scrollTop += row.bottom - view.bottom;
    }
  };
}
