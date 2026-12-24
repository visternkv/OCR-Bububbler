import { positionCount } from "./templates.mjs";
import { icon } from "./project-folders.mjs";

const byId = id => document.getElementById(id);
const storageKey = "ilin.ocr.shortcuts.v2";
const positions = Array.from({ length: positionCount }, (_, i) => "position-" + (i + 1));
const commandOrder = ["scan", "precise-scan", "import-translation", "insert-translation", "apply-type", "cancel"];
const modifiers = /^(?:Control|Ctrl|Alt|AltGraph|Shift|Meta|OS)(?:Left|Right)?$/i;
const russian = "ЙЦУКЕНГШЩЗХЪФЫВАПРОЛДЖЭЯЧСМИТЬБЮЁ";
const english = "QWERTYUIOP[]ASDFGHJKL;'ZXCVBNM,." + String.fromCharCode(96);
const names = {
  BracketLeft: "[", BracketRight: "]", Comma: ",", Period: ".", Slash: "/", Backslash: "\\",
  Semicolon: ";", Quote: "'", Backquote: String.fromCharCode(96), Minus: "-", Equal: "=",
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Space: "Space", " ": "Space",
  NumpadAdd: "Num +", NumpadSubtract: "Num -", NumpadMultiply: "Num *", NumpadDivide: "Num /",
  NumpadDecimal: "Num .", NumpadEnter: "Num Enter",
};

// Use the physical key so a combination recorded in Russian also works in
// English. Some Photoshop builds only provide key or a Windows keyCode.
function baseKey(event) {
  const code = event.code;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return "Num " + code.slice(6);
  if (names[code]) return names[code];
  const key = event.key && event.key !== "Unidentified" ? event.key : code;
  if (names[key]) return names[key];
  if (/^(?:F(?:[1-9]|1\d|2[0-4])|Home|End|PageUp|PageDown|Enter|Insert)$/.test(key)) return key;
  const n = event.keyCode;
  if (n >= 65 && n <= 90 || n >= 48 && n <= 57) return String.fromCharCode(n);
  if (n >= 112 && n <= 135) return "F" + (n - 111);
  if (key?.length === 1) {
    const letter = key.toUpperCase();
    const pos = russian.indexOf(letter);
    if (pos >= 0) return english[pos];
    if (/^[A-Z0-9]$/.test(letter) || Object.values(names).includes(letter)) return letter;
  }
}

function combination(event, mac) {
  const key = baseKey(event);
  if (!key || (!mac && event.metaKey)) return null;
  const keys = [];
  if (event.metaKey) keys.push("Cmd");
  if (event.ctrlKey) keys.push("Ctrl");
  if (event.altKey) keys.push(mac ? "Option" : "Alt");
  if (event.shiftKey) keys.push("Shift");
  if (!keys.length && (key === "Enter" || key === "Space")) return null;
  return [...keys, key].join("+");
}

function readBindings(key) {
  try {
    const entries = JSON.parse(window.localStorage.getItem(key) || "[]");
    return new Map(entries.filter(pair => Array.isArray(pair) && pair.length === 2 &&
      pair.every(part => typeof part === "string" && part.length)));
  } catch { return new Map(); }
}

// Migrate just once. The old key stays intact for previous plugin builds.
function loadBindings(project) {
  try {
    if (window.localStorage.getItem(storageKey) != null) return readBindings(storageKey);
  } catch { return new Map(); }
  const old = readBindings("ilin.ocr.shortcuts.v1");
  const saved = new Map();
  for (const id of commandOrder) if (old.has(id)) saved.set(id, old.get(id));
  if (project) {
    for (const [index, type] of project.types.slice(0, positionCount).entries()) {
      const keys = old.get(JSON.stringify([project.id, type.id]));
      if (keys && !Array.from(saved.values()).includes(keys)) saved.set(positions[index], keys);
    }
  }
  if (old.size) {
    try { window.localStorage.setItem(storageKey, JSON.stringify(Array.from(saved))); }
    catch { /* Allow use in this session. Explicit saves report storage errors. */ }
  }
  return saved;
}

function editing(node) {
  for (let el = node; el; el = el.parentNode) {
    if (el.isContentEditable ||
        /^(input|textarea|select|option|sp-textfield|sp-textarea|sp-picker|sp-menu|sp-menu-item|sp-checkbox)$/i.test(el.tagName)) return true;
  }
  return false;
}

function handleButton(element, fn) {
  element.setAttribute("role", "button");
  element.setAttribute("tabindex", "0");
  element.addEventListener("click", fn);
  element.addEventListener("keydown", event => {
    if (!event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      fn();
    }
  });
}

export function setupShortcuts(commands, templates, showStatus, mac = false) {
  const toggle = byId("settings-toggle");
  const workspace = byId("workspace");
  const screen = byId("shortcuts");
  const note = byId("shortcut-note");
  const save = byId("save-shortcuts");
  const rows = new Map();
  const labels = new Map();
  let saved = loadBindings(templates.pinnedProject());
  let draft, recording;
  icon(toggle, "settings", 18);

  function updateHints() {
    for (const [id, {button}] of commands) {
      const keys = saved.get(id);
      if (keys) {
        button.setAttribute("data-hint", button.textContent.trim() + " · " + keys);
        button.setAttribute("aria-keyshortcuts", keys.replace(/^Cmd\+/, "Meta+").replace("Option+", "Alt+").replace(/^Ctrl\+/, "Control+"));
      } else {
        button.removeAttribute("data-hint");
        button.removeAttribute("aria-keyshortcuts");
      }
    }
  }

  function message(text = "", error = false) {
    note.textContent = text;
    note.hidden = !text;
    note.setAttribute("data-error", String(error));
  }

  function paint(id) {
    const { button, clear } = rows.get(id);
    const keys = draft.get(id);
    const waiting = id === recording;
    button.textContent = waiting ? "Нажмите…" : keys || "Задать";
    button.setAttribute("aria-pressed", String(waiting));
    button.setAttribute("aria-label", labels.get(id) + " · " + button.textContent);
    button.setAttribute("data-bound", String(Boolean(keys)));
    clear.hidden = !keys;
  }

  function listen(id) {
    const previous = recording;
    recording = id;
    if (previous) paint(previous);
    save.disabled = Boolean(id);
    if (id) {
      paint(id);
      rows.get(id).button.focus();
      message("Нажмите клавиши. Esc — отмена, Delete — убрать.");
    } else message();
  }

  function clearBinding(id) {
    draft.delete(id);
    listen(null);
    paint(id);
    rows.get(id).button.focus();
  }

  function addRow(container, id, name) {
    const row = document.createElement("div");
    row.className = "shortcut-row";
    row.setAttribute("data-binding", id);
    const label = document.createElement("div");
    label.className = "shortcut-name";
    label.textContent = name;
    row.appendChild(label);
    const controls = document.createElement("div");
    controls.className = "shortcut-controls";
    const button = document.createElement("div");
    button.className = "shortcut-key";
    handleButton(button, () => listen(recording === id ? null : id));
    controls.appendChild(button);
    const clear = document.createElement("div");
    clear.className = "shortcut-clear";
    clear.textContent = "×";
    clear.setAttribute("aria-label", "Убрать сочетание для «" + name + "»");
    clear.setAttribute("title", "Убрать сочетание");
    handleButton(clear, () => clearBinding(id));
    controls.appendChild(clear);
    row.appendChild(controls);
    container.appendChild(row);
    rows.set(id, {button, clear});
    paint(id);
  }

  function open() {
    if (workspace.hidden || toggle.getAttribute("aria-disabled") === "true") return;
    const actions = byId("command-keys"), styles = byId("style-keys");
    for (const container of [actions, styles]) {
      while (container.firstChild) container.removeChild(container.firstChild);
    }
    rows.clear();
    labels.clear();
    for (const id of commandOrder) labels.set(id, commands.get(id).button.textContent.trim());
    positions.forEach((id, i) => labels.set(id, (i + 1) + (i === 2 ? "-я позиция" : "-ая позиция")));
    draft = new Map(Array.from(saved).filter(([id]) => labels.has(id)));
    for (const id of commandOrder) addRow(actions, id, labels.get(id));
    for (const id of positions) addRow(styles, id, labels.get(id));
    workspace.hidden = true;
    screen.hidden = false;
    listen(null);
    rows.get("scan").button.focus();
    byId("shortcut-list").scrollTop = 0;
  }

  function close() {
    listen(null);
    draft = null;
    screen.hidden = true;
    workspace.hidden = false;
    toggle.focus();
  }

  function assign(keys) {
    for (const [other, used] of draft) {
      if (other !== recording && keys === used) {
        message(keys + " уже назначено для «" + labels.get(other) + "».", true);
        return;
      }
    }
    draft.set(recording, keys);
    listen(null);
  }

  handleButton(toggle, open);
  byId("cancel-shortcuts").addEventListener("click", close);
  save.addEventListener("click", () => {
    if (!draft || recording) return;
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(Array.from(draft)));
    } catch {
      message("Не удалось сохранить сочетания. Проверьте доступ к данным плагина.", true);
      return;
    }
    saved = draft;
    updateHints();
    close();
    showStatus("Горячие клавиши сохранены.");
  });
  updateHints();

  function consume(event) {
    event.preventDefault();
    event.stopPropagation();
  }
  document.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    const key = event.key || event.code;
    if (draft) {
      if (key === "Escape" || key === "Esc" || event.keyCode === 27) {
        consume(event);
        if (!event.repeat) recording ? listen(null) : close();
      } else if (recording) {
        if (key === "Tab") return listen(null);
        consume(event);
        if (event.repeat || modifiers.test(key)) return;
        if (key === "Delete" || key === "Backspace") return clearBinding(recording);
        const keys = combination(event, mac);
        if (keys) assign(keys);
        else message(mac ? "Попробуйте букву или цифру с Cmd, Option, Ctrl или Shift." : "Попробуйте букву, цифру или F-клавишу с Ctrl, Alt или Shift.", true);
      }
      return;
    }
    if (!saved.size || workspace.hidden || event.repeat || modifiers.test(key) ||
        editing(event.target) || editing(document.activeElement) || workspace.querySelector("[data-dragging]")) return;
    const keys = combination(event, mac);
    if (!keys) return;
    for (const [id, {button, activate}] of commands) {
      if (saved.get(id) !== keys) continue;
      if (button.disabled || button.hidden) return;
      consume(event);
      return activate();
    }
    if (byId("apply-type").disabled) return;
    const index = positions.findIndex(id => saved.get(id) === keys);
    if (index < 0) return;
    consume(event);
    try { templates.applyPosition(index); } catch (error) { showStatus(error.message, true); }
  }, true);
  window.addEventListener("blur", () => { if (recording) listen(null); });
}
