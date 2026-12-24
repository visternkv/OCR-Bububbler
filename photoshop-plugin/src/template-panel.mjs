import { app } from "photoshop";
import { availableTemplates, fontCatalog, positionCount, presets, resolveType, saveTemplates } from "./templates.mjs";
import { ancestors, projectFolders, projectLabel } from "./project-folders.mjs";
import { exportProject, importProject, newId, numberFields } from "./project-file.mjs";

const byId = id => document.getElementById(id);
function checkCapacity(project) {
  if (project.types.length >= positionCount) {
    throw new Error("В шаблоне «" + projectLabel(project) + "» уже заняты все 10 позиций. Перенесите стиль в другую папку или удалите его.");
  }
}

const switches = ["bold", "italic", "upper"];

function fillPicker(id, options, selected) {
  const picker = byId(id);
  const menu = picker.querySelector("sp-menu");
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  for (const option of options) {
    const item = document.createElement("sp-menu-item");
    item.setAttribute("value", option.id);
    item.textContent = option.label;
    if (option.id === selected) item.setAttribute("selected", "true");
    menu.appendChild(item);
  }
  picker.value = selected;
}

function readNumber(id) {
  const raw = byId(id).value.trim().replace(",", ".");
  if (!raw && (id === "size" || id === "leading")) return null;
  const [name, min, max] = numberFields[id];
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value < min || value > max || id === "tracking" && !Number.isInteger(value)) {
    throw new Error(name + " — " + (id === "tracking" ? "целое число " : "") + "от " + min + " до " + max + ".");
  }
  return value;
}

function uniqueName(value, items, except) {
  const name = value.trim();
  if (!name || name.length > 60) throw new Error("Укажите название длиной от 1 до 60 символов.");
  if (items.some(item => item.id !== except && item.label.toLowerCase() === name.toLowerCase())) {
    throw new Error("Название «" + name + "» уже занято.");
  }
  return name;
}

function fontMessage(style) {
  return style.missing ? "Нет шрифта " + style.missing + ". Замена — " + style.font.label + "." : "";
}

export function setupTemplates(showStatus, apply, perform) {
  let { templates, active, pinned } = availableTemplates();
  let catalog;
  let draft;
  let editing;
  let pendingChildren = [];
  const error = byId("editor-status");
  const editor = byId("editor");
  const workspace = byId("workspace");
  const folders = projectFolders({ templates, active }, {
    apply, error: showStatus, current: () => active, select: selectStyle, edit: editTemplate,
    pinned: () => pinned,
    pin(project) {
      const nextPin = pinned === project.id ? null : project.id;
      const selected = nextPin ? project : active;
      saveTemplates(templates, selected, nextPin);
      pinned = nextPin;
      active = selected;
      if (pinned) {
        folders.openProject(templates, project);
        render();
      } else folders.render(templates, active);
      showStatus(pinned ? "Закреплён шаблон «" + projectLabel(project) + "»." : "Шаблон откреплён.");
    },
    move(project, from, to) {
      if (templates.get(project.id) !== project || from === to || !project.types[from] || !project.types[to]) return;
      const types = project.types.slice();
      const [item] = types.splice(from, 1);
      types.splice(to, 0, item);
      const updated = { ...project, types };
      const next = new Map(templates).set(project.id, updated);
      const selected = project === active ? updated : active;
      saveTemplates(next, selected, pinned);
      templates = next;
      active = selected;
      folders.render(templates, active);
    },
    export(project) {
      perform(async () => {
        const count = await exportProject(templates, project);
        if (count) showStatus("Сохранено папок в JSON · " + count);
      });
    },
    copy(project) {
      editTemplate(project, folders.chosen(project));
      copyTemplate();
    },
    addFolder(parent) {
      const base = presets[0];
      const source = parent ?? base;
      const type = source.types.find(type => type.id === source.initial);
      editTemplate({
        id: newId(), label: "", parent: parent?.id, initial: type.id,
        autoSize: source.autoSize, types: [parent ? type : { ...type, label: "Основа" }],
      }, type.id);
      byId("load-project").hidden = false;
      byId("template-name").focus();
    },
    addStyle() {
      checkCapacity(active);
      editTemplate(active, folders.chosen(active));
      addStyle();
    },
  });

  function fonts() {
    catalog ??= fontCatalog(app.fonts);
    return catalog;
  }

  function styleFor(id) {
    return resolveType(active, id, fonts());
  }

  function showStyle() {
    const style = styleFor(folders.chosen(active));
    byId("current-project").textContent = projectLabel(active);
    byId("current-project").title = "Проект для вставки · " + projectLabel(active);
    const { character, font } = style;
    const details = [font.label, character.size ? character.size + " пт" : "Авто", character.width + "%"];
    if (character.bold) details.push("Полужирный");
    if (character.italic) details.push("Курсив");
    if (character.upper) details.push("Прописные");
    byId("style-info").textContent = [details.join(" · "), fontMessage(style)].filter(Boolean).join("\n");
    byId("color-options").hidden = !character.colors;
    if (character.colors) {
      const colors = Object.entries(character.colors).map(([id, label]) => ({ id, label }));
      if (!character.colors[character.color]) colors.push({ id: character.color, label: character.color });
      fillPicker("reply-color", colors, character.color);
    }
  }

  function selectStyle(project, id) {
    if (project === active && id === folders.chosen(active)) return;
    if (project !== active) {
      saveTemplates(templates, project, pinned);
      active = project;
    }
    folders.select(active, id);
    showStyle();
    folders.reveal();
  }

  function render(id = folders.chosen(active)) {
    folders.select(active, id);
    folders.render(templates, active);
    showStyle();
    folders.reveal();
  }

  function commit(next, selected, id = folders.chosen(selected)) {
    const nextPin = next.has(pinned) ? pinned : null;
    saveTemplates(next, selected, nextPin);
    pinned = nextPin;
    templates = next;
    active = selected;
    folders.openProject(templates, selected);
    render(id);
  }

  function filterFonts() {
    const query = byId("font-search").value.trim().toLowerCase();
    const current = catalog.byName.get(editing.font);
    const options = [{ id: editing.font, label: current?.label ?? editing.font + " (нет)" }];
    const matches = catalog.faces.filter(face => face !== current &&
      (face.label + " " + face.name + " " + face.family).toLowerCase().includes(query));
    // Keep the native menu responsive even with very large font collections.
    for (const face of matches.slice(0, 100)) options.push({ id: face.name, label: face.label });
    fillPicker("font", options, editing.font);
    const note = byId("font-note");
    const messages = [fontMessage(resolveType(draft, editing.id, catalog))];
    if (matches.length > 100) messages.push("Показаны первые 100. Уточните поиск.");
    if (query && !matches.length) messages.push("Других совпадений нет.");
    note.textContent = messages.filter(Boolean).join("\n");
    note.hidden = !note.textContent;
  }

  function displayType(type) {
    editing = type;
    fillPicker("initial-type", draft.types, draft.initial);
    fillPicker("edit-type", draft.types, type.id);
    byId("type-name").value = type.label;
    byId("font-search").value = "";
    filterFonts();
    for (const id of Object.keys(numberFields)) byId(id).value = String(type[id] ?? "");
    byId("color").value = type.color;
    for (const id of switches) byId(id).checked = type[id];
    byId("destination").value = "stay";
    byId("keep-style").checked = draft.types.length === 1;
    updateTransfer();
    error.hidden = true;
  }

  function readType() {
    const label = uniqueName(byId("type-name").value, draft.types, editing.id);
    const color = byId("color").value.trim().replace(/^#/u, "").toLowerCase();
    if (!/^[0-9a-f]{6}$/u.test(color)) throw new Error("Введите цвет в формате #112233.");
    const values = { label, color: "#" + color, font: byId("font").value };
    for (const id of Object.keys(numberFields)) values[id] = readNumber(id);
    for (const id of switches) values[id] = byId(id).checked;
    Object.assign(editing, values);
  }

  function handleEditor(id, action, event = "click") {
    byId(id).addEventListener(event, () => {
      error.hidden = true;
      try {
        action();
      } catch (reason) {
        byId("edit-type").value = editing.id;
        error.textContent = reason.message;
        error.hidden = false;
      }
    });
  }

  const remove = byId("remove-template");
  function projectOptions() {
    const options = Array.from(templates.values()).filter(item => item.id !== draft.id);
    const parents = options.filter(item => item.id !== "base" && !ancestors(templates, item).has(draft.id));
    byId("parent-row").hidden = presets.some(item => item.id === draft.id);
    fillPicker("parent-project", [{ id: "root", label: "Верхний уровень" }, ...parents], draft.parent ?? "root");
    byId("transfer").hidden = !templates.has(draft.id);
    fillPicker("destination", [{ id: "stay", label: "Оставить на месте" },
      ...options.map(item => ({ id: item.id, label: projectLabel(item) }))], "stay");
  }

  function updateTransfer() {
    const transfer = byId("destination").value !== "stay";
    byId("keep-style").hidden = !transfer;
    byId("keep-style").disabled = draft.types.length === 1;
    byId("edit-type").disabled = byId("add-type").disabled = byId("copy-template").disabled = transfer;
    byId("remove-type").disabled = transfer || draft.types.length === 1;
  }

  byId("destination").addEventListener("change", updateTransfer);
  function editTemplate(template, id = folders.chosen(template)) {
    pendingChildren = [];
    byId("load-project").hidden = byId("load-info").hidden = true;
    byId("copy-template").hidden = !templates.has(template.id);
    catalog = fontCatalog(app.fonts);
    draft = JSON.parse(JSON.stringify(template));
    byId("template-name").value = draft.label;
    remove.hidden = !templates.has(draft.id) || presets.some(preset => preset.id === draft.id);
    byId("reset-template").hidden = !presets.some(item => item.id === draft.id && item !== template);
    remove.textContent = "Удалить папку";
    projectOptions();
    workspace.hidden = true;
    editor.hidden = false;
    editor.querySelector(".editor-fields").scrollTop = 0;
    displayType(draft.types.find(type => type.id === id) ?? draft.types[0]);
  }

  function closeEditor() {
    editor.hidden = true;
    workspace.hidden = false;
    draft = editing = null;
    pendingChildren = [];
    folders.reveal();
  }

  byId("load-project").addEventListener("click", async () => {
    const current = draft;
    const parent = byId("parent-project").value;
    const load = byId("load-project");
    load.disabled = true;
    try {
      const imported = await importProject(templates);
      if (!imported || draft !== current) return;
      const [root, ...children] = imported;
      root.parent = parent === "root" ? undefined : parent;
      editTemplate(root);
      pendingChildren = children;
      byId("load-info").textContent = "Загружено папок · " + imported.length + ". Нажмите «Сохранить», чтобы добавить их.";
      byId("load-info").hidden = false;
    } catch (reason) {
      if (draft !== current) return;
      error.textContent = reason.message;
      error.hidden = false;
    } finally {
      load.disabled = false;
    }
  });
  byId("reset-template").addEventListener("click", () => {
    editTemplate(presets.find(preset => preset.id === draft.id));
  });
  byId("cancel-edit").addEventListener("click", closeEditor);
  byId("font-search").addEventListener("input", filterFonts);
  byId("font").addEventListener("change", () => {
    editing.font = byId("font").value;
    const note = byId("font-note");
    note.textContent = fontMessage(resolveType(draft, editing.id, catalog));
    note.hidden = !note.textContent;
  });
  byId("initial-type").addEventListener("change", () => { draft.initial = byId("initial-type").value; });
  byId("type-name").addEventListener("change", () => {
    const label = byId("type-name").value.trim();
    if (!label || !editing) return;
    for (const id of ["initial-type", "edit-type"]) {
      const items = byId(id).querySelectorAll("sp-menu-item");
      for (const item of items) if (item.getAttribute("value") === editing.id) item.textContent = label;
    }
  });
  handleEditor("edit-type", () => {
    const next = draft.types.find(type => type.id === byId("edit-type").value);
    if (!next || next === editing) return;
    readType();
    displayType(next);
  }, "change");
  function addStyle() {
    checkCapacity(draft);
    let index = draft.types.length + 1;
    while (draft.types.some(type => type.label === "Тип " + index)) index++;
    const type = { ...editing, id: newId(), label: "Тип " + index };
    draft.types.push(type);
    displayType(type);
    byId("type-name").focus();
  }
  handleEditor("add-type", () => {
    readType();
    addStyle();
  });
  handleEditor("remove-type", () => {
    if (draft.types.length <= 1) return;
    draft.types = draft.types.filter(type => type !== editing);
    if (draft.initial === editing.id) draft.initial = draft.types[0].id;
    displayType(draft.types[0]);
  });
  function copyTemplate() {
    const parent = byId("parent-project").value;
    draft.parent = parent === "root" ? undefined : parent;
    draft.id = newId();
    projectOptions();
    const name = byId("template-name").value.trim().slice(0, 46);
    let label = name + " · копия", index = 1;
    const used = new Set(Array.from(templates.values(), item => item.label.toLowerCase()));
    while (used.has(label.toLowerCase())) label = name + " · копия " + ++index;
    byId("template-name").value = label;
    byId("template-name").focus();
    remove.hidden = true;
    byId("reset-template").hidden = true;
  }
  handleEditor("copy-template", copyTemplate);
  handleEditor("save-template", () => {
    readType();
    draft.label = uniqueName(byId("template-name").value, [...templates.values(), ...pendingChildren], draft.id);
    if (draft.id !== "base" && draft.label.toLowerCase() === "без папки"
        && templates.get(draft.id)?.label !== draft.label) throw new Error("Название «Без папки» уже занято.");
    const parent = byId("parent-project").value;
    draft.parent = parent === "root" ? undefined : parent;
    const next = new Map(templates).set(draft.id, draft);
    for (const child of pendingChildren) next.set(child.id, child);
    const destination = templates.get(byId("destination").value);
    if (destination) {
      checkCapacity(destination);
      const label = uniqueName(editing.label, destination.types);
      const type = { ...editing, label, id: newId() };
      const target = { ...destination, types: [...destination.types, type] };
      if (!byId("keep-style").checked && draft.types.length > 1) {
        const types = draft.types.filter(item => item !== editing);
        next.set(draft.id, { ...draft, types, initial: draft.initial === editing.id ? types[0].id : draft.initial });
      }
      commit(next.set(target.id, target), target, type.id);
    } else {
      commit(next, draft, editing.id);
    }
    closeEditor();
    showStatus("Проект «" + projectLabel(active) + "» сохранён.");
  });
  handleEditor("remove-template", () => {
    if (remove.textContent !== "Подтвердить удаление") {
      remove.textContent = "Подтвердить удаление";
      return;
    }
    const next = new Map(templates);
    next.delete(draft.id);
    for (const project of next.values()) {
      if (project.parent === draft.id) next.set(project.id, { ...project, parent: draft.parent });
    }
    commit(next, next.get(active.id) ?? next.get(draft.parent) ?? next.get("base"));
    closeEditor();
    showStatus("Папка удалена. Вложенные проекты сохранены.");
  });

  render();
  return {
    setBusy: folders.setBusy,
    pinnedProject: () => templates.get(pinned),
    applyPosition(index) {
      if (byId("apply-type").disabled) return;
      const project = templates.get(pinned);
      if (!project) return showStatus("Закрепите шаблон звездой у названия папки.");
      const type = project.types[index];
      if (!type) return showStatus("Позиция " + (index + 1) + " в шаблоне «" + projectLabel(project) + "» свободна.");
      if (project !== active) saveTemplates(templates, project, pinned);
      active = project;
      folders.openProject(templates, project);
      render(type.id);
      return apply({ keepColor: true });
    },
    insertion() { return styleFor(active.initial); },
    fontMap() { return fonts().byName; },
    selected() {
      const style = styleFor(folders.chosen(active));
      if (style.character.colors) style.character = { ...style.character, color: byId("reply-color").value };
      return style;
    },
    fontMessage,
  };
}
