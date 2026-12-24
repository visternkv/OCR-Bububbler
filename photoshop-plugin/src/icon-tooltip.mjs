// UXP does not consistently show title on a custom button containing SVG.
// One overlay serves the entire tree, including rows created after expansion.
export function iconTooltip(list) {
  const tip = document.getElementById("icon-tooltip");
  const panel = document.getElementById("workspace");
  let owner, timer;

  function dismiss() {
    clearTimeout(timer);
    if (!owner) return;
    owner.removeAttribute("aria-describedby");
    owner = null;
    tip.hidden = true;
  }

  function show() {
    if (!owner || panel.hidden) return dismiss();
    const area = document.body.getBoundingClientRect();
    const anchor = owner.getBoundingClientRect();
    const view = (list.contains?.(owner) ? list : panel).getBoundingClientRect();
    if (anchor.bottom <= Math.max(view.top, area.top) || anchor.top >= Math.min(view.bottom, area.bottom)) {
      return dismiss();
    }
    const margin = 6;
    const width = area.right - area.left;
    const height = area.bottom - area.top;
    tip.textContent = owner.getAttribute("data-hint");
    tip.style.maxWidth = Math.min(275, width - 2 * margin) + "px";
    tip.style.left = tip.style.top = "0px";
    tip.hidden = false;
    const box = tip.getBoundingClientRect();
    const w = box.right - box.left;
    const h = box.bottom - box.top;
    const center = (anchor.left + anchor.right) / 2 - area.left;
    const above = anchor.top - area.top - margin - h;
    const below = anchor.bottom - area.top + margin;
    tip.style.left = Math.round(Math.max(margin, Math.min(center - w / 2, width - margin - w))) + "px";
    tip.style.top = Math.round(above >= margin ? above : Math.min(below, height - margin - h)) + "px";
    owner.setAttribute("aria-describedby", tip.id);
  }

  function target(node) {
    while (node && node !== panel) {
      if (node.getAttribute?.("data-hint")) return node;
      node = node.parentNode;
    }
    return null;
  }

  function hover(event) {
    const next = event.buttons || event.pointerType === "touch" ? null : target(event.target);
    if (next === owner) return;
    dismiss();
    if (!next) return;
    owner = next;
    timer = setTimeout(show, 300);
  }

  // Pointer movement is also handled because UXP versions differ in their
  // support for hover transitions when the pointer crosses an SVG path.
  panel.addEventListener("pointerover", hover, true);
  document.addEventListener("pointermove", hover, true);
  panel.addEventListener("pointerout", event => {
    if (owner && target(event.relatedTarget) !== owner) dismiss();
  }, true);
  panel.addEventListener("pointerleave", dismiss);
  list.addEventListener("scroll", dismiss);
  panel.addEventListener("scroll", dismiss);
  document.addEventListener("pointerdown", dismiss, true);
  document.addEventListener("keydown", dismiss, true);
  window.addEventListener("blur", dismiss);
  window.addEventListener("resize", dismiss);
  return dismiss;
}
