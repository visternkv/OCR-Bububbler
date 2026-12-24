// Manhattan distance to the nearest foreground pixel, capped just beyond the search radius.
export function distanceToMarks(marks, width, height, radius) {
  const distance = new Uint16Array(marks.length);
  const limit = radius + 1;
  for (let y = 0; y < height; y += 1) {
    const start = y * width;
    const end = start + width;
    let left = limit;
    for (let i = start; i < end; i += 1) {
      const above = y ? distance[i - width] + 1 : limit;
      left = marks[i] ? 0 : Math.min(limit, left + 1, above);
      distance[i] = left;
    }
  }
  for (let y = height - 1; y >= 0; y -= 1) {
    const start = y * width;
    const hasBelow = y + 1 < height;
    let right = limit;
    for (let i = start + width - 1; i >= start; i -= 1) {
      const below = hasBelow ? distance[i + width] + 1 : limit;
      right = Math.min(distance[i], right + 1, below);
      distance[i] = right;
    }
  }
  return distance;
}

// Connected groups of foreground pixels. The input mask is consumed as we walk it.
export function inkComponents(mask, width, height) {
  const queue = new Int32Array(mask.length);
  const components = [];
  let end = 0;
  const add = index => {
    if (!mask[index]) return;
    mask[index] = 0;
    queue[end++] = index;
  };
  for (let i = 0; i < mask.length; i += 1) {
    if (!mask[i]) continue;
    end = 0;
    add(i);
    let left = width;
    let right = 0;
    let top = height;
    let bottom = 0;
    for (let next = 0; next < end; next += 1) {
      const index = queue[next];
      const x = index % width;
      const y = Math.floor(index / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      if (x > 0) add(index - 1);
      if (x + 1 < width) add(index + 1);
      if (y > 0) add(index - width);
      if (y + 1 < height) add(index + width);
    }
    if (end < 3) continue;
    const w = right - left + 1;
    const h = bottom - top + 1;
    let upperLeft = right;
    let upperRight = left;
    let middleLeft = right;
    let middleRight = left;
    let lowerLeft = right;
    let lowerRight = left;
    for (let next = 0; next < end; next += 1) {
      const x = queue[next] % width;
      const y = Math.floor(queue[next] / width);
      if (y - top < h * .5) {
        upperLeft = Math.min(upperLeft, x);
        upperRight = Math.max(upperRight, x);
      }
      if (y - top >= h * .38 && y - top < h * .69) {
        middleLeft = Math.min(middleLeft, x);
        middleRight = Math.max(middleRight, x);
      }
      if (bottom - y < h * .3) {
        lowerLeft = Math.min(lowerLeft, x);
        lowerRight = Math.max(lowerRight, x);
      }
    }
    components.push({ x: (left + right) / 2, y: (top + bottom) / 2, left, right, top, bottom, w, h, pixels: end,
      fill: end / (w * h), upperWidth: upperRight - upperLeft + 1, lowerWidth: lowerRight - lowerLeft + 1,
      middleWidth: middleRight - middleLeft + 1,
      upperX: (upperLeft + upperRight) / 2, lowerX: (lowerLeft + lowerRight) / 2 });
  }
  return components;
}
