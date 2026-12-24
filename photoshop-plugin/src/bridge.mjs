import { CHANNEL, CHUNK_SIZE, encodeChunk } from "./transport.mjs";

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const readyTimeout = 15_000;
const requestTimeout = 240_000;

export function makeBridge(view, mac = false) {
  let ready = false;
  let wake;
  let sequence = 0;
  let pending;
  let loadError = null;
  const send = (kind, data = {}) => view.postMessage({ channel: CHANNEL, kind, ...data });
  view.addEventListener("loadstart", () => {
    ready = false;
    loadError = null;
    pending?.finish(new Error("Модуль OCR перезапустился. Повторите действие."));
  });
  view.addEventListener("loaderror", () => {
    ready = false;
    loadError = new Error("Локальный модуль OCR не загрузился. Откройте панель заново.");
    wake?.();
    pending?.finish(loadError);
  });
  view.addEventListener("loadstop", () => {
    loadError = null;
    send("hello");
  });
  window.addEventListener("message", event => {
    const data = event.data;
    if (event.source !== view || data?.channel !== CHANNEL) return;
    if (data.kind === "ready") {
      ready = true;
      loadError = null;
      wake?.();
    }
    if (!pending || data.id !== pending.id) return;
    if (data.kind === "progress") pending.report?.(data.message, data.percent);
    if (data.kind === "error") pending.finish(new Error(data.message));
    if (data.kind === "result") pending.finish(null, data.value);
  });

  async function waitUntilReady(signal) {
    for (let elapsed = 0; !ready && elapsed < readyTimeout; elapsed += 250) {
      if (signal?.aborted) throw signal.reason;
      if (loadError) throw loadError;
      // Wake on the first ready message. Retry only while the WebView is loading.
      await new Promise(resolve => {
        wake = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", wake);
          wake = null;
          resolve();
        };
        const timer = setTimeout(wake, 250);
        signal?.addEventListener("abort", wake, { once: true });
        try { send("hello"); } catch { /* WebView may still be starting. */ }
      });
    }
    if (!ready) throw new Error(mac ? "Модуль OCR не запустился. Проверьте обновления macOS и перезапустите Photoshop." : "Модуль OCR не запустился. Проверьте WebView2 и перезапустите Photoshop.");
  }

  return {
    async request(action, data = {}, bytes = new Uint8Array(0), { signal, report } = {}) {
      await waitUntilReady(signal);
      if (signal?.aborted) throw signal.reason;
      const id = ++sequence;
      const reply = new Promise((resolve, reject) => {
        const abort = () => finish(signal.reason);
        const timer = setTimeout(() => finish(new Error("Модуль OCR не ответил вовремя.")), requestTimeout);
        function finish(error, value) {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (pending?.id === id) pending = null;
          if (error) {
            try { send("cancel", { id }); } catch { /* The request is already ending. */ }
            reject(error);
          } else resolve(value);
        }
        pending = { id, report, finish };
        signal?.addEventListener("abort", abort, { once: true });
      });
      // The engine may reply while the plug-in yields between upload chunks.
      reply.catch(() => {});
      try {
        send("begin", { id, action, data, bytes: bytes.length });
        for (let start = 0; start < bytes.length && pending?.id === id; start += CHUNK_SIZE) {
          send("chunk", { id, data: encodeChunk(bytes.subarray(start, start + CHUNK_SIZE)) });
          if (start + CHUNK_SIZE < bytes.length && start % (CHUNK_SIZE * 8) === 0) await delay(0);
        }
        if (pending?.id === id) send("run", { id });
      } catch (error) {
        pending?.finish(error);
      }
      return reply;
    },
  };
}
