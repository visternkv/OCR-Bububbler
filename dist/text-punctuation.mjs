const punctuation = /--|["'«»‹›„“”‟‚‘’‛「」『』｢｣〝〞〟❛❜❝❞＂＇]/gu;
const openingQuotes = /[«‹„‟‚‛「『｢〝❛❝]/u;
const closingQuotes = /[»›”’」』｣〞〟❜❞]/u;
const apostrophes = /['’＇]/u;
const wordCharacter = /[\p{L}\p{N}\p{M}]/u;
const openingBoundary = /[\s\p{Ps}\p{Pi}\p{Pd}:]/u;
const closingBoundary = /[\s\p{Pe}\p{Pf}\p{Pd}\p{Po}]/u;

function opensQuote(text, index, depth) {
  const before = text[index - 1] ?? "";
  const after = text[index + 1] ?? "";
  const atStart = !before || openingBoundary.test(before);
  const atEnd = !after || closingBoundary.test(after);
  if (atStart !== atEnd) return atStart;
  if (!depth) return true;
  // A colon or a dash can introduce a nested quote, even before any words are typed.
  while (index > 0 && /[ \t\u00A0]/u.test(text[index - 1])) index -= 1;
  return /[:\p{Ps}\p{Pd}]/u.test(text[index - 1] ?? "");
}

export function normalizeTextPunctuation(text, removedAt) {
  let depth = 0;
  return text.replace(punctuation, (mark, index) => {
    if (mark === "--") {
      removedAt?.(index + 1);
      return "—";
    }
    const before = text[index - 1] ?? "";
    const after = text[index + 1] ?? "";
    if (apostrophes.test(mark) && wordCharacter.test(before)
      && (wordCharacter.test(after) || !depth)) return mark;
    const rightQuoteStartsWord = (mark === "”" || mark === "’") && wordCharacter.test(after)
      && (!before || openingBoundary.test(before));
    const opening = openingQuotes.test(mark) || rightQuoteStartsWord
      || (!closingQuotes.test(mark) && opensQuote(text, index, depth));
    depth = Math.max(0, depth + (opening ? 1 : -1));
    return opening ? "«" : "»";
  });
}

export function textDelta(before, after) {
  let start = 0;
  let previousEnd = before.length;
  let nextEnd = after.length;
  while (start < previousEnd && start < nextEnd && before[start] === after[start]) start += 1;
  while (previousEnd > start && nextEnd > start && before[previousEnd - 1] === after[nextEnd - 1]) {
    previousEnd -= 1;
    nextEnd -= 1;
  }
  return { start, previousEnd, nextEnd };
}

function adjustedOffset(offset, removed) {
  const next = removed.findIndex(index => index >= offset);
  return offset - (next < 0 ? removed.length : next);
}

function formatEdit(value, caret, typed, pendingApostrophe) {
  let original = value;
  if (pendingApostrophe && wordCharacter.test(typed[0] ?? "")
    && caret === pendingApostrophe.index + 1 + typed.length
    && value.length === pendingApostrophe.length + typed.length && value[pendingApostrophe.index] === "»") {
    const { index, mark } = pendingApostrophe;
    original = value.slice(0, index) + mark + value.slice(index + 1);
  }
  const removed = [];
  const text = normalizeTextPunctuation(original, index => removed.push(index));
  const last = adjustedOffset(caret - 1, removed);
  // The next letter can resolve a closing single quote as an apostrophe inside a word.
  const apostrophe = typed.length === 1 && apostrophes.test(typed) && text[last] === "»"
    && wordCharacter.test(original[caret - 2] ?? "") ? { index: last, mark: typed, length: text.length } : undefined;
  return { original, text, removed, apostrophe };
}

export function bindTextPunctuation(input, onEdit, { keepNativeUndo = false } = {}) {
  let pendingApostrophe;
  let replacing = false;

  function finish(inputType, { original, removed, apostrophe }) {
    pendingApostrophe = apostrophe;
    onEdit(inputType, original, removed);
  }

  function apply(event) {
    if (event.isComposing || replacing) return;
    const { value, selectionStart, selectionEnd, selectionDirection, scrollTop, scrollLeft } = input;
    if (keepNativeUndo && (event.inputType === "historyUndo" || event.inputType === "historyRedo")) {
      finish(event.inputType, { original: value, removed: [] });
      return;
    }
    const typed = event.inputType === "insertText" ? event.data ?? "" : "";
    const edit = formatEdit(value, selectionStart, typed, pendingApostrophe);
    if (edit.text !== value) {
      input.setRangeText(edit.text, 0, value.length);
      input.setSelectionRange(adjustedOffset(selectionStart, edit.removed), adjustedOffset(selectionEnd, edit.removed), selectionDirection);
      input.scrollTop = scrollTop;
      input.scrollLeft = scrollLeft;
    }
    finish(event.inputType, edit);
  }

  function insert(event, entered, inputType) {
    if (!event.cancelable || event.isComposing || !entered) return;
    const doc = input.ownerDocument;
    if (doc.activeElement !== input || typeof doc.execCommand !== "function") return;
    const { value, selectionStart, selectionEnd, selectionDirection } = input;
    const addition = entered.replace(/\r\n?/gu, "\n");
    const caret = selectionStart + addition.length;
    const raw = value.slice(0, selectionStart) + addition + value.slice(selectionEnd);
    const edit = formatEdit(raw, caret, inputType === "insertText" ? addition : "", pendingApostrophe);
    if (edit.text === raw) return;
    // One browser edit keeps undo available for the in-place editor and editable PSD layers.
    const { start, previousEnd, nextEnd } = textDelta(value, edit.text);
    input.setSelectionRange(start, previousEnd);
    replacing = true;
    let inserted;
    try {
      inserted = doc.execCommand("insertText", false, edit.text.slice(start, nextEnd));
    } finally {
      replacing = false;
    }
    if (!inserted) {
      input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
      return;
    }
    event.preventDefault();
    const adjusted = adjustedOffset(caret, edit.removed);
    input.setSelectionRange(adjusted, adjusted);
    finish(inputType, edit);
  }

  if (keepNativeUndo) {
    input.addEventListener("beforeinput", event => {
      if (event.inputType === "insertText") insert(event, event.data, "insertText");
    });
    input.addEventListener("paste", event => insert(event, event.clipboardData?.getData("text/plain"), "insertFromPaste"));
  }
  input.addEventListener("input", apply);
  input.addEventListener("compositionend", apply);
  input.addEventListener("blur", () => { pendingApostrophe = undefined; });
}
