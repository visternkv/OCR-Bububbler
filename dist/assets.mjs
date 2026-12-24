export const assets = new URL("./assets/", import.meta.url);
const scripts = new Map();

export function pageFileFormat(file) {
  const extension = file.name.match(/\.(psd|psb|png|jpe?g)$/iu)?.[1].toLowerCase();
  if (extension) return extension === "jpeg" ? "jpg" : extension;
  if (file.type === "image/png") return "png";
  if (file.type === "image/jpeg") return "jpg";
  return null;
}

export const photoshopFormat = format => format === "psd" || format === "psb";

export function canvasOf(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(width));
  canvas.height = Math.max(1, Math.ceil(height));
  return canvas;
}

export function releaseCanvas(canvas) {
  if (!canvas) return;
  canvas.width = 1;
  canvas.height = 1;
}

export function loadScript(path) {
  if (scripts.has(path)) return scripts.get(path);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL(path, assets);
    script.onload = resolve;
    script.onerror = () => {
      script.remove();
      scripts.delete(path);
      reject(new Error("Компонент редактора не загрузился. Попробуйте ещё раз."));
    };
    document.head.append(script);
  });
  scripts.set(path, promise);
  return promise;
}
