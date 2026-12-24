import { storage, shell } from "uxp";
import { CHANNEL } from "./transport.mjs";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const windowsRestart = "Перезапустите OCR-Bububbler. Если ошибка повторится, проверьте WebView2 Runtime и установите плагин заново.";
const binary = { format: storage.formats.binary };

// Some older UXP versions don't expose AbortController or throwIfAborted.
export function scanControllerForHost() {
  if (typeof AbortController === "function") {
    const native = new AbortController();
    if (typeof native.signal.throwIfAborted === "function") return native;
  }
  const listeners = new Set();
  const signal = {
    aborted: false,
    addEventListener(type, fn) { if (type === "abort") listeners.add(fn); },
    removeEventListener(type, fn) { listeners.delete(fn); },
    throwIfAborted() { if (signal.aborted) throw signal.reason; },
  };
  return { signal, abort() {
    if (signal.aborted) return;
    signal.aborted = true;
    signal.reason = Object.assign(new Error("Сканирование отменено."), { name: "AbortError" });
    for (const fn of listeners) fn();
    listeners.clear();
  } };
}

async function put(folder, name, contents = "1", options) {
  const file = await folder.createFile(name, { overwrite: true });
  if (options) await file.write(contents, options);
  else await file.write(contents);
  return file;
}

async function listing(folder) {
  return new Map((await folder.getEntries()).map(entry => [entry.name, entry]));
}

async function stop(folder) {
  if (!folder) return;
  try { await put(folder, "stop"); } catch { /* The worker has already exited. */ }
}

async function receive(folder, name, signal, report, restart, startup = false) {
  const end = Date.now() + (startup ? 35000 : 240000);
  let lastProgress;
  while (Date.now() < end) {
    signal?.throwIfAborted();
    const files = await listing(folder);
    if (files.has("failure.json")) {
      const failure = files.get("failure.json");
      const { message } = JSON.parse(await failure.read());
      await failure.delete();
      throw new Error(message || restart);
    }
    if (files.has(name)) {
      if (startup) return;
      const result = files.get(name);
      const text = await result.read();
      await result.delete();
      return JSON.parse(text);
    }
    if (!startup && !files.has("online")) throw new Error(restart);
    if (report && files.has("progress.json")) {
      try {
        const raw = await files.get("progress.json").read();
        if (raw !== lastProgress) {
          lastProgress = raw;
          const event = JSON.parse(raw);
          report(event.message, event.percent);
        }
      } catch { /* Worker replaced this optional progress message. */ }
    }
    await wait(85);
  }
  throw new Error("Модуль не ответил. " + restart);
}

// On Photoshop 24 and 25 the engine runs in the installed WebView2 or WebKit
// host. The launch marker has no document data or code. Only write a job
// after Photoshop has obtained user consent and the local host is ready.
export function makeCompatibilityBridge(mac = false) {
  const restart = mac ? "Разрешите открыть start.ilinocr через OCR-Bububbler-Worker. Проверьте обновления Safari и перезапустите Photoshop." : windowsRestart;
  let session;
  async function connect(signal) {
    if (session) {
      try {
        if ((await listing(session.folder)).has("online")) return session;
      } catch { /* idle shutdown */ }
      session = null;
    }
    const data = await storage.localFileSystem.getDataFolder();
    const folder = await data.createFolder("ilin-run-" + Date.now() + "-" + Math.random().toString(36).slice(2).padEnd(8, "0"));
    const marker = await put(folder, "start.ilinocr", "ILIN OCR session 1");
    try {
      const error = await shell.openPath(marker.nativePath || storage.localFileSystem.getNativePath(marker),
        "Разрешите запуск локального модуля OCR-Bububbler для Photoshop 24 и 25. Изображения остаются на этом компьютере.");
      if (error) throw new Error("Локальный модуль OCR-Bububbler не открыт. " + error);
      await receive(folder, "online", signal, null, restart, true);
      session = { folder, sequence: 0 };
      return session;
    } catch (err) {
      try {
        if ((await listing(folder)).has("active")) await stop(folder);
        else {
          const entries = await listing(folder);
          if (entries.has(marker.name)) await marker.delete();
          await folder.delete();
        }
      } catch { /* A failed startup may already have removed its marker. */ }
      throw err;
    }
  }
  return {
    async close() {
      const old = session;
      session = null;
      await stop(old?.folder);
    },
    async request(action, data = {}, bytes = new Uint8Array(0), { signal, report } = {}) {
      if (action === "end-scan" && !session) return;
      signal?.throwIfAborted();
      const current = await connect(signal);
      const { folder } = current;
      const id = ++current.sequence;
      let reply;
      try {
        if (bytes.length) {
          const buffer = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
          await put(folder, "input.bin", buffer, binary);
        }
        await put(folder, "request.json", JSON.stringify({ id, action, data, bytes: bytes.length }));
        await put(folder, "submit");
        reply = await receive(folder, "result-" + id + ".json", signal, report, restart);
        if (reply?.id !== id || reply.channel !== CHANNEL || !["result", "error"].includes(reply.kind)) {
          throw new Error(restart);
        }
      } catch (err) {
        if (session === current) session = null;
        await stop(folder);
        throw err;
      }
      if (reply.kind === "error") throw new Error(reply.message);
      return reply.value;
    },
  };
}
