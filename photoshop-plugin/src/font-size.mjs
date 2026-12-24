// Prefer the font size of a native text layer or the measured glyphs of a word.
// Some OCR passes only return line bounds. Use the median line height (column
// width for vertical text), never the full height of a multiline balloon.
export function originalMeasure(spot) {
  const word = spot.firstWordSize;
  if (word?.fontSize > 0 || word?.inkHeight > 0) return word;
  const heights = spot.inkBoxes
    .filter(line => !line.original || /[\p{L}\p{N}]/u.test(line.original))
    .map(line => (line.vertical ?? spot.vertical) ? line.box.width : line.box.height)
    .filter(value => Number.isFinite(value) && value >= 2)
    .sort((a,b) => a-b);
  if (!heights.length) return null;
  const mid = Math.floor(heights.length / 2);
  return { inkHeight: heights.length % 2 ? heights[mid] : (heights[mid - 1] + heights[mid]) / 2 };
}

export function originalTargetPx(measure, context, fontAt, verticalScale) {
  let size = measure?.fontSize;
  if (!(size > 0) && measure?.inkHeight > 0) {
    context.font = fontAt(100);
    const metrics = context.measureText("Н");
    const capHeight = (metrics.actualBoundingBoxAscent + (metrics.actualBoundingBoxDescent || 0)) || 72;
    size = measure.inkHeight * 100 / capHeight * 100 / verticalScale;
  }
  return Number.isFinite(size) && size > 0 ? size * .7 : null;
}

// Both the WebView canvas and Photoshop's CharacterStyle.size use document pixels.
// Convert the two-point tolerance once per reference, including fractional sizes.
export function bubbleSizeRange(referencePx, resolution) {
  const pxPerPoint = resolution / 72;
  const delta = 2 * pxPerPoint;
  return {
    min: Math.max(.01 * pxPerPoint, referencePx - delta),
    max: Math.min(1296 * pxPerPoint, referencePx + delta),
  };
}
