export function workloadThreads(device = globalThis.navigator) {
  const cores = device?.hardwareConcurrency || 4;
  // OCR models have a separate WASM heap in each worker.
  const capacity = Math.min(8, cores, device?.deviceMemory || 4);
  return Math.max(1, Math.round(capacity / 2));
}

export function yieldToBrowser() {
  // Let input run between OCR steps without waiting for a background-tab timer or a paint.
  if (globalThis.scheduler?.yield) return globalThis.scheduler.yield();
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
