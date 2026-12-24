// Load packaged scripts with relative URLs. This also works when the WebView
// opens a local file and its browser blocks fetch() for file: resources.
const resources = new Map();
const waiting = new Map();

globalThis.ilinOcrResource = (name, data) => {
  const accept = waiting.get(name);
  if (!accept) return;
  const decoded = atob(data);
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
  const type = name.endsWith(".wasm") ? "application/wasm"
    : /\.(?:mjs|js)$/u.test(name) ? "text/javascript" : "application/octet-stream";
  accept(new Blob([bytes], { type }));
};

function packaged(name) {
  if (resources.has(name)) return resources.get(name);
  const pending = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const cleanUp = () => {
      waiting.delete(name);
      script.remove();
    };
    waiting.set(name, blob => {
      cleanUp();
      resolve(blob);
    });
    script.onerror = () => {
      cleanUp();
      resources.delete(name);
      reject(new Error("Не удалось загрузить компонент OCR " + name + "."));
    };
    script.src = "./packed/" + name + ".js";
    document.head.append(script);
  });
  resources.set(name, pending);
  return pending;
}

// WebKit gives file: and plugin: documents opaque origins. Their workers
// cannot fetch blob URLs created by the parent. Package the model bytes
// with the worker and keep the executable core in the worker script.
const isolatedWebKit = typeof MAC_BUILD !== "undefined" && MAC_BUILD;
function dataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const urls = new Map();

async function assetURL(name) {
  if (!urls.has(name)) urls.set(name, packaged(name).then(blob => isolatedWebKit ? dataURL(blob) : URL.createObjectURL(blob)).catch(error => {
    urls.delete(name);
    throw error;
  }));
  return urls.get(name);
}

const tesseractWorkers = new Map();
const modelOrigin = "https://ilin-ocr.invalid";

async function tesseractOptions(language, core) {
  const [coreURL, workerPath] = await Promise.all([
    isolatedWebKit ? modelOrigin : assetURL(core),
    tesseractWorkerURL(language, core),
  ]);
  return { corePath: coreURL + "#core.js", workerPath, langPath: modelOrigin, cacheMethod: "none" };
}

function tesseractWorkerURL(language, core) {
  if (tesseractWorkers.has(language)) return tesseractWorkers.get(language);
  const script = (async () => {
    const names = language.split("+").map(id => id + ".traineddata.gz");
    const [worker, ...models] = await Promise.all([packaged("worker.min.js"), ...names.map(assetURL)]);
    const routes = Object.fromEntries(names.map((name, index) => [modelOrigin + "/" + name, models[index]]));
    const assetLoader = `
const models = ${JSON.stringify(routes)};
const localFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (url, options) => {
  const path = String(url);
  if (Object.hasOwn(models, path)) return localFetch(models[path], options);
  if (path.startsWith("blob:") || path.startsWith("data:")) return localFetch(url, options);
  return Promise.reject(new Error("Missing bundled OCR asset"));
};
`;
    return URL.createObjectURL(new Blob([isolatedWebKit ? await packaged(core) : "", "\n", assetLoader, worker], { type: "text/javascript" }));
  })().catch(error => {
    tesseractWorkers.delete(language);
    throw error;
  });
  tesseractWorkers.set(language, script);
  return script;
}

let koreanWorkerURL;

async function makeKoreanWorker() {
  koreanWorkerURL ??= (async () => {
    const names = [
      "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm", "korean-dict.txt",
      "ch_PP-OCRv5_det_mobile.onnx", "korean_PP-OCRv5_rec_mobile.onnx",
    ];
    if (isolatedWebKit) names.shift(); // Runtime JS is linked into the module worker.
    const [script, ...files] = await Promise.all([packaged("korean-worker.js"), ...names.map(assetURL)]);
    const configuration = JSON.stringify(Object.fromEntries(names.map((name, index) => [name, files[index]])));
    return URL.createObjectURL(new Blob(
      ["globalThis.ocrWorkerAssets = " + configuration + ";\n", script],
      { type: "text/javascript" }
    ));
  })().catch(error => {
    koreanWorkerURL = null;
    throw error;
  });
  return new Worker(await koreanWorkerURL, { type: "module" });
}

export const offlineOcr = {
  workerOptions: tesseractOptions,
  makeKoreanWorker,
  emptyLineFallbacks: { jpn: "jpn_best", jpn_vert: "jpn_vert_best" },
};
