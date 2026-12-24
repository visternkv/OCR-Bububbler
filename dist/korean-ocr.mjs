export function createKoreanOcrReader(signal, makeWorker = () => new Worker(new URL("./korean-ocr-worker.mjs", import.meta.url), { type: "module" })) {
  if (typeof Worker !== "function" || typeof OffscreenCanvas !== "function") return null;
  let worker;
  let opening;
  let unavailable = false;
  let sequence = 0;
  const requests = new Map();

  const stop = error => {
    unavailable = true;
    worker?.terminate();
    for (const request of requests.values()) request.finish(error);
  };
  signal.addEventListener("abort", () => stop(signal.reason), { once: true });

  const start = () => opening ??= Promise.resolve().then(makeWorker).then(engine => {
    if (signal.aborted) {
      engine.terminate();
      signal.throwIfAborted();
    }
    worker = engine;
    worker.addEventListener("error", event => stop(new Error(event.message || "Дополнительное распознавание прервалось.")));
    worker.addEventListener("message", ({ data }) => {
      if (data.error) stop(new Error(data.error));
      else requests.get(data.id)?.finish(null, data.lines);
    });
    return worker;
  });

  return async (image, jobSignal = signal) => {
    jobSignal.throwIfAborted();
    if (unavailable) return [];
    try {
      const engine = await start();
      jobSignal.throwIfAborted();
      return await new Promise((resolve, reject) => {
        const id = ++sequence;
        const abort = () => finish(jobSignal.reason);
        const timer = setTimeout(() => stop(new Error("Дополнительное распознавание не ответило вовремя.")), 45_000);
        function finish(error, lines) {
          clearTimeout(timer);
          jobSignal.removeEventListener("abort", abort);
          requests.delete(id);
          if (error) reject(error);
          else resolve(lines);
        }
        requests.set(id, { finish });
        jobSignal.addEventListener("abort", abort, { once: true });
        try {
          engine.postMessage({ id, ...image }, [image.pixels.buffer]);
        } catch (error) {
          finish(error);
        }
      });
    } catch (error) {
      jobSignal.throwIfAborted();
      signal.throwIfAborted();
      if (!unavailable) stop(error);
      console.warn(error);
      return [];
    }
  };
}
