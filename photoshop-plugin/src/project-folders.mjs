import { rowDrag } from "./row-drag.mjs";
import { positionCount } from "./templates.mjs";
import { iconTooltip } from "./icon-tooltip.mjs";

// Template IDs remain stable because older PSDs refer to them. Folder state is
// kept separately so expanding a branch never rewrites the user's styles.
const stateKey = "ilin.lettering.folders.v1";
const byId = id => document.getElementById(id);
const lightTheme = window.matchMedia?.("(prefers-color-scheme: light)");

const paths = {
  pin: "M8 1l2.2 4.6 5 .7-3.6 3.5.8 5L8 12.4l-4.4 2.4.8-5L.8 6.3l5-.7z",
  down: "M3 6l5 5 5-5",
  up: "M3 10l5-5 5 5",
  edit: "M3 10l8-8 3 3-8 8-4 1z M9 4l3 3",
  copy: "M5 10H2V2h8v3 M6 6h8v8H6z",
  folder: "M1 4V2h5l2 2h7v9H1z M8 6v5 M5.5 8.5h5",
  export: "M2 9v5h12V9 M8 10V1.5 M4 5.5l4-4 4 4",
  apply: "M15 8A7 7 0 1 1 1 8a7 7 0 0 1 14 0 M5 8h6 M8 5l3 3-3 3",
  settings: "M6.6 1h2.8l.4 1.8 1.4.8 1.8-.5 1.4 2.4-1.3 1.3v2.4l1.3 1.3-1.4 2.4-1.8-.5-1.4.8-.4 1.8H6.6l-.4-1.8-1.4-.8-1.8.5-1.4-2.4 1.3-1.3V6.8L1.6 5.5 3 3.1l1.8.5 1.4-.8z M10.4 8A2.4 2.4 0 1 1 5.6 8a2.4 2.4 0 1 1 4.8 0",
};

function element(parent, name, text) {
  const el = document.createElement("div");
  el.className = name;
  if (text != null) el.textContent = text;
  parent.appendChild(el);
  return el;
}

export function icon(holder, key, size = 15) {
  // Photoshop can drop inherited SVG attributes and fill open paths black.
  // Assign fill and stroke directly on the path.
  const pinned = key === "pin" && holder.getAttribute("aria-pressed") === "true";
  const color = pinned ? (lightTheme?.matches ? "#a76100" : "#ffca52") : lightTheme?.matches ? "#373737" : "#eeeeee";
  const fill = pinned ? color : "none";
  holder.innerHTML = '<svg viewBox="0 0 16 16" style="width:' + size + 'px;height:' + size + 'px"><path fill="' + fill + '" stroke="' +
    color + '" stroke-width="' + (key === "settings" ? 1.3 : 1.6) + '" stroke-linejoin="round" stroke-linecap="round" d="' + paths[key] + '"/></svg>';
}

export function projectLabel(template) {
  return template.id === "base" && template.label === "Стандартный" ? "Без папки" : template.label;
}

export function ancestors(templates, template) {
  const ids = new Set();
  while (template && !ids.has(template.id)) {
    ids.add(template.id);
    template = templates.get(template.parent);
  }
  return ids;
}

export function projectFolders(initial, actions) {
  const list = byId("projects");
  const dismissHint = iconTooltip(list);
  let state;
  try { state = JSON.parse(window.localStorage.getItem(stateKey)); } catch { /* first launch */ }
  const open = new Set(Array.isArray(state?.open) ? state.open : ancestors(initial.templates, initial.active));
  const choices = new Map();
  for (const project of initial.templates.values()) {
    const id = state?.choices?.[project.id];
    if (project.types.some(type => type.id === id)) choices.set(project.id, id);
  }
  let busy = false;
  const drag = rowDrag(list, () => !busy && !byId("workspace").hidden);
  let selectedRow, selectedHeader;
  let headers = new Map();
  let rows = new Map();

  function remember() {
    try {
      window.localStorage.setItem(stateKey, JSON.stringify({
        open: Array.from(open), choices: Object.fromEntries(choices),
      }));
    } catch { /* The template data is saved independently. */ }
  }

  function bind(el, label, run, nativeTitle = true) {
    if (nativeTitle) el.setAttribute("title", label);
    el.setAttribute("aria-label", label);
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    function activate() {
      dismissHint();
      if (busy) return;
      try { run(); } catch (reason) { actions.error(reason.message, true); }
    }
    el.addEventListener("click", activate);
    el.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      activate();
    });
    return el;
  }

  function button(holder, key, title, run, hint = title) {
    const el = bind(element(holder, "project-icon"), title, run, false);
    el.setAttribute("data-hint", hint);
    el.setAttribute("data-action", key);
    icon(el, key);
    return el;
  }

  function highlight(project) {
    selectedRow?.removeAttribute("data-selected");
    selectedHeader?.removeAttribute("data-current");
    selectedHeader = headers.get(project.id);
    selectedRow = rows.get(project.id)?.get(chosen(project));
    selectedHeader?.setAttribute("data-current", "true");
    selectedRow?.setAttribute("data-selected", "true");
  }

  function chosen(project) {
    const id = choices.get(project.id);
    return project.types.some(type => type.id === id) ? id : project.initial;
  }

  function reveal() {
    const item = selectedRow?.getBoundingClientRect().height ? selectedRow : selectedHeader;
    if (!item || !list.clientHeight) return;
    const bounds = list.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    if (rect.top < bounds.top) {
      const header = selectedHeader.getBoundingClientRect();
      const top = rect.bottom - header.top < list.clientHeight - 4 ? header.top : rect.top;
      list.scrollTop += top - bounds.top - 3;
    }
    else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom + 3;
  }

  function drawStyle(holder, project, type, index) {
    const row = element(holder, "style-row");
    row.setAttribute("data-style", type.id);
    rows.get(project.id).set(type.id, row);
    const grip = element(row, "style-grip");
    grip.setAttribute("tabindex", "0");
    grip.setAttribute("role", "button");
    grip.setAttribute("data-hint", "Перетащите стиль вверх или вниз внутри папки");
    grip.setAttribute("aria-label", "Переместить «" + type.label + "» стрелками вверх или вниз");
    const shade = lightTheme?.matches ? "#353535" : "#eeeeee";
    grip.innerHTML = '<svg viewBox="0 0 16 16" style="width:16px;height:16px">' +
      [5, 11].map(y => [5, 11].map(x => '<circle cx="' + x + '" cy="' + y + '" r="1.65" fill="' + shade + '"/>').join("")).join("") + '</svg>';
    const move = (from, to) => {
      try { actions.move(project, from, to); }
      catch (error) { actions.error(error.message, true); }
    };
    grip.addEventListener("pointerdown", event => {
      const group = Array.from(rows.get(project.id).values());
      drag.begin(event, group, index, move);
    });
    grip.addEventListener("keydown", event => {
      if (busy || event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
      const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
      if (!step || !project.types[index + step]) return;
      event.preventDefault();
      move(index, index + step);
      rows.get(project.id)?.get(type.id)?.querySelector(".style-grip")?.focus();
    });
    element(row, "style-number", index < positionCount ? String(index + 1) : "–");
    const choose = bind(element(row, "style-select"), type.label + " · " + type.font,
      () => actions.select(project, type.id));
    const name = element(choose, "project-name", type.upper ? type.label.toUpperCase() : type.label);
    if (type.bold) name.style.fontWeight = "bold";
    if (type.italic) name.style.fontStyle = "italic";
    element(choose, "style-size", type.size == null ? "Авто" : String(type.size).replace(".", ",") + " пт");
    button(row, "edit", "Изменить стиль «" + type.label + "»", () => actions.edit(project, type.id), "Изменить стиль реплики");
    button(row, "apply", "Назначить «" + type.label + "» выделенным слоям", () => {
      actions.select(project, type.id);
      if (!byId("apply-type").disabled) actions.apply({ keepColor: true });
      else actions.error("Выделите текстовые слои в Photoshop.");
    }, "Применить параметры шрифта, сохранив цвет и эффекты");
  }

  function render(templates, active) {
    dismissHint();
    drag.stop();
    const offset = list.scrollTop;
    headers = new Map();
    rows = new Map();
    while (list.firstChild) list.removeChild(list.firstChild);
    const children = new Map();
    for (const project of templates.values()) {
      const parent = templates.has(project.parent) ? project.parent : null;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(project);
    }

    function drawProject(parent, project, depth) {
      if (headers.has(project.id)) return;
      const group = element(parent, "project");
      group.setAttribute("data-project", project.id);
      const bar = element(group, "project-header");
      headers.set(project.id, bar);
      const toggle = bind(element(bar, "project-toggle"), projectLabel(project), () => {
        if (open.has(project.id)) {
          open.delete(project.id);
        } else {
          actions.select(project, chosen(project));
          open.add(project.id);
        }
        expand();
        remember();
        if (open.has(project.id)) reveal();
      }, false);
      const chevron = element(toggle, "project-chevron");
      element(toggle, "project-name", projectLabel(project)).title = projectLabel(project);
      element(toggle, "project-count", "(" + project.types.length + ")");
      const pinned = project.id === actions.pinned();
      const label = pinned ? "Открепить шаблон" : "Закрепить шаблон для горячих клавиш";
      const star = button(bar, "pin", label + " «" + projectLabel(project) + "»", () => actions.pin(project), label);
      star.setAttribute("aria-pressed", String(pinned));
      if (pinned) icon(star, "pin");
      button(bar, "copy", "Копировать стили в новую папку", () => actions.copy(project));
      button(bar, "edit", "Настроить проект «" + project.label + "»", () => actions.edit(project, chosen(project)), "Изменить проект и его стили");
      button(bar, "export", "Сохранить папку со стилями в JSON", () => actions.export(project));
      if (project.id !== "base") {
        button(bar, "folder", "Добавить подпапку", () => actions.addFolder(project));
      }
      const content = element(group, "project-content");
      // Render the rows of a collapsed branch only on its first expansion.
      function expand() {
        const expanded = open.has(project.id);
        toggle.setAttribute("aria-expanded", String(expanded));
        chevron.setAttribute("data-hint", expanded ? "Свернуть папку" : "Раскрыть папку");
        icon(chevron, expanded ? "up" : "down");
        content.hidden = !expanded;
        if (!expanded || content.firstChild) return;
        if (children.has(project.id)) {
          const nested = element(content, "project-children");
          if (depth < 3) nested.style.marginLeft = "8px";
          for (const child of children.get(project.id)) drawProject(nested, child, depth + 1);
        }
        rows.set(project.id, new Map());
        project.types.forEach((type, index) => drawStyle(content, project, type, index));
        if (project.id === actions.current().id) highlight(project);
      }
      expand();
    }

    for (const project of children.get(null) ?? []) drawProject(list, project, 0);
    highlight(active);
    list.scrollTop = offset;
  }

  bind(byId("add-project"), "Создать папку проекта", () => actions.addFolder(null));
  bind(byId("add-style"), "Добавить стиль в выбранный проект", () => actions.addStyle());
  return {
    chosen,
    reveal,
    render,
    select(project, id) {
      choices.set(project.id, id);
      highlight(project);
      byId("add-style").setAttribute("title", "Добавить стиль в «" + projectLabel(project) + "»");
      remember();
    },
    openProject(templates, project) {
      for (const id of ancestors(templates, project)) open.add(id);
      for (const id of open) if (!templates.has(id)) open.delete(id);
      for (const id of choices.keys()) if (!templates.has(id)) choices.delete(id);
    },
    setBusy(value) {
      if (value) { dismissHint(); drag.stop(); }
      busy = value;
      byId("types-pane").setAttribute("data-busy", String(value));
    },
  };
}
