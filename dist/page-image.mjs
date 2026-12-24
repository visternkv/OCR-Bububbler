import { canvasOf, releaseCanvas } from "./assets.mjs";
import { MAX_PSD_PIXELS, pageSideLimit } from "./psd-layers.mjs";

export const MAX_PAGE_FILE_SIZE = 240 * 1024 * 1024;
const jpegFrames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

export function checkPageDimensions(width, height, format) {
  const maxSide = pageSideLimit(format);
  if (!width || !height || width > maxSide || height > maxSide || width * height > MAX_PSD_PIXELS) {
    const side = format === "psb" ? "65 535" : "30 000";
    throw new Error("Страница слишком большая. Поддерживается до 30 млн пикселей и до " + side + " px по каждой стороне.");
  }
  return width * height;
}

async function pngDimensions(file) {
  const header = new DataView(await file.slice(0, 33).arrayBuffer());
  if (header.byteLength < 33 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a
    || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) {
    throw new Error("Не удалось прочитать заголовок PNG.");
  }
  return [header.getUint32(16), header.getUint32(20)];
}

async function jpegDimensions(file, signal) {
  const read = async offset => new DataView(await file.slice(offset, offset + 65_536).arrayBuffer());
  let header = await read(0);
  const invalidHeader = () => new Error("Не удалось прочитать заголовок JPG.");
  if (header.byteLength < 2 || header.getUint16(0) !== 0xffd8) throw invalidHeader();
  let start = 0;
  let cursor = 2;
  while (cursor + 2 <= file.size) {
    if (cursor - start + 9 > header.byteLength && start + header.byteLength < file.size) {
      header = await read(cursor);
      start = cursor;
      signal?.throwIfAborted();
    }
    const offset = cursor - start;
    if (header.getUint8(offset) !== 0xff) break;
    const marker = header.getUint8(offset + 1);
    if (marker === 0xff) {
      cursor += 1;
      continue;
    }
    if (marker === 0xda || marker === 0xd9 || cursor + 4 > file.size) break;
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) {
      cursor += 2;
      continue;
    }
    const length = header.getUint16(offset + 2);
    if (length < 2 || cursor + 2 + length > file.size) break;
    if (jpegFrames.has(marker)) {
      if (length < 8) break;
      return [header.getUint16(offset + 7), header.getUint16(offset + 5)];
    }
    cursor += 2 + length;
  }
  throw invalidHeader();
}

export async function inspectRaster(file, format, signal) {
  signal?.throwIfAborted();
  if (file.size > MAX_PAGE_FILE_SIZE) throw new Error("Размер " + format.toUpperCase() + " должен быть до 240 МБ.");
  const dimensions = format === "png" ? await pngDimensions(file) : await jpegDimensions(file, signal);
  signal?.throwIfAborted();
  return checkPageDimensions(...dimensions);
}

export async function readRaster(file, format, progress, signal) {
  await inspectRaster(file, format, signal);
  signal?.throwIfAborted();
  progress?.("Читаем " + format.toUpperCase(), 12);
  let image;
  let objectUrl;
  let source;
  try {
    if (typeof createImageBitmap === "function") {
      image = await createImageBitmap(file);
    } else {
      objectUrl = URL.createObjectURL(file);
      image = new Image();
      image.src = objectUrl;
      await image.decode();
    }
    signal?.throwIfAborted();
    const width = image.naturalWidth ?? image.width;
    const height = image.naturalHeight ?? image.height;
    checkPageDimensions(width, height);
    source = canvasOf(width, height);
    source.getContext("2d").drawImage(image, 0, 0);
    return source;
  } catch (error) {
    releaseCanvas(source);
    signal?.throwIfAborted();
    throw new Error("Не удалось открыть изображение " + format.toUpperCase() + ".", { cause: error });
  } finally {
    image?.close?.();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}
