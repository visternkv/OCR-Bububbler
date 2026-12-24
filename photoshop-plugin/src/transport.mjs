export const CHANNEL = "ilin-ocr-v1";
export const CHUNK_SIZE = 192 * 1024;

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeChunk(bytes) {
  let encoded = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const word = bytes[i] * 65536 + bytes[i + 1] * 256 + bytes[i + 2];
    encoded += alphabet[word >> 18] + alphabet[(word >> 12) & 63]
      + alphabet[(word >> 6) & 63] + alphabet[word & 63];
  }
  if (i === bytes.length) return encoded;
  const first = bytes[i], second = bytes[i + 1] ?? 0;
  return encoded + alphabet[first >> 2] + alphabet[((first & 3) << 4) | (second >> 4)]
    + (i + 1 < bytes.length ? alphabet[(second & 15) << 2] + "=" : "==");
}
