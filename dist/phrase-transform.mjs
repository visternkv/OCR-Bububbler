import { clamp } from "./model.mjs";

export const defaultTransform = { dx: 0, dy: 0, scaleX: 1, scaleY: 1, angle: 0 };

const center = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });

function rotate(x, y, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: x * cos - y * sin, y: x * sin + y * cos };
}

export function transformedFrame(bounds, transform = defaultTransform) {
  const width = bounds.width * transform.scaleX;
  const height = bounds.height * transform.scaleY;
  const middle = center(bounds);
  return { x: middle.x + transform.dx - width / 2, y: middle.y + transform.dy - height / 2,
    width, height, angle: transform.angle };
}

export function rotateFrame(frame, around) {
  const angle = around?.angle ?? 0;
  if (!angle) return { ...frame, angle: 0 };
  const middle = center(frame);
  const pivot = center(around);
  const offset = rotate(middle.x - pivot.x, middle.y - pivot.y, angle);
  return { ...frame, x: pivot.x + offset.x - frame.width / 2, y: pivot.y + offset.y - frame.height / 2, angle };
}

export function frameRelativeToGuide(frame, guide) {
  const local = rotateFrame(frame, { ...guide, angle: -guide.angle });
  return {
    x: (local.x - guide.x) / guide.width,
    y: (local.y - guide.y) / guide.height,
    width: frame.width / guide.width,
    height: frame.height / guide.height,
    angle: frame.angle - guide.angle,
  };
}

export function frameFromGuide(frame, guide) {
  const local = {
    x: guide.x + frame.x * guide.width,
    y: guide.y + frame.y * guide.height,
    width: frame.width * guide.width,
    height: frame.height * guide.height,
  };
  return { ...rotateFrame(local, guide), angle: guide.angle + frame.angle };
}

function rotatedSize(width, height, angle) {
  const cos = Math.abs(Math.cos(angle));
  const sin = Math.abs(Math.sin(angle));
  return { width: width * cos + height * sin, height: width * sin + height * cos };
}

export function frameBounds(frame) {
  const middle = center(frame);
  const size = rotatedSize(frame.width, frame.height, frame.angle);
  return { x: middle.x - size.width / 2, y: middle.y - size.height / 2, ...size };
}

export function frameContains(frame, point) {
  const middle = center(frame);
  const offset = rotate(point.x - middle.x, point.y - middle.y, -frame.angle);
  return Math.abs(offset.x) <= frame.width / 2 && Math.abs(offset.y) <= frame.height / 2;
}

export function boundTransform(transform, bounds, page) {
  const middle = center(bounds);
  const size = rotatedSize(bounds.width * transform.scaleX, bounds.height * transform.scaleY, transform.angle);
  const fit = Math.min(1, page.width / size.width, page.height / size.height);
  const halfWidth = size.width * fit / 2;
  const halfHeight = size.height * fit / 2;
  return {
    ...transform,
    scaleX: transform.scaleX * fit,
    scaleY: transform.scaleY * fit,
    dx: clamp(middle.x + transform.dx, halfWidth, page.width - halfWidth) - middle.x,
    dy: clamp(middle.y + transform.dy, halfHeight, page.height - halfHeight) - middle.y,
  };
}

export function identicalTransform(a, b) {
  if (a.frame || b.frame) {
    return Boolean(a.frame && b.frame && Object.keys(a.frame).every(key => Math.abs(a.frame[key] - b.frame[key]) < 1e-8));
  }
  return Object.keys(defaultTransform).every(key => Math.abs(a[key] - b[key]) < .001);
}

export function transformFromDrag(drag, point, page, constrained = false) {
  const { start, bounds, transform, handle, minimum = 0, cornerSpan = 1 } = drag;
  const changeX = point.x - start.x;
  const changeY = point.y - start.y;
  if (handle === "move") {
    const axis = constrained ? drag.moveAxis ?? (Math.abs(changeX) >= Math.abs(changeY) ? "x" : "y") : null;
    return boundTransform({ ...transform, dx: transform.dx + (axis === "y" ? 0 : changeX),
      dy: transform.dy + (axis === "x" ? 0 : changeY) }, bounds, page);
  }
  if (handle === "rotate") {
    const middle = center(bounds);
    const x = middle.x + transform.dx;
    const y = middle.y + transform.dy;
    let angle = transform.angle + Math.atan2(point.y - y, point.x - x) - Math.atan2(start.y - y, start.x - x);
    if (constrained) angle = Math.round(angle / (Math.PI / 12)) * (Math.PI / 12);
    angle = Math.atan2(Math.sin(angle), Math.cos(angle));
    return boundTransform({ ...transform, angle }, bounds, page);
  }

  const signX = handle.endsWith("w") ? -1 : Number(handle.endsWith("e"));
  const signY = handle.startsWith("n") ? -1 : Number(handle.startsWith("s"));
  const delta = rotate(changeX, changeY, -transform.angle);
  const minX = Math.max(.12, Math.min(1, minimum / bounds.width));
  const minY = Math.max(.12, Math.min(1, minimum / bounds.height));
  const spanX = bounds.width * (signX && signY ? cornerSpan : 1);
  if (constrained) {
    const middle = center(bounds);
    const pivotX = middle.x + transform.dx;
    const pivotY = middle.y + transform.dy;
    const roomWidth = 2 * Math.min(pivotX, page.width - pivotX);
    const roomHeight = 2 * Math.min(pivotY, page.height - pivotY);
    if (!signX || !signY) {
      const axis = signX ? "scaleX" : "scaleY";
      const basis = rotatedSize(signX ? bounds.width : 0, signY ? bounds.height : 0, transform.angle);
      const fixed = rotatedSize(signX ? 0 : bounds.width * transform.scaleX,
        signY ? 0 : bounds.height * transform.scaleY, transform.angle);
      const max = Math.min(8,
        basis.width > 1e-7 ? (roomWidth - fixed.width) / basis.width : Infinity,
        basis.height > 1e-7 ? (roomHeight - fixed.height) / basis.height : Infinity);
      if (max <= 0) return transform;
      const change = signX ? signX * delta.x / bounds.width : signY * delta.y / bounds.height;
      const minimumScale = Math.min(max, signX ? minX : minY);
      return { ...transform, [axis]: clamp(transform[axis] + 2 * change, minimumScale, max) };
    }
    const x = signX * spanX * transform.scaleX / 2;
    const y = signY * bounds.height * transform.scaleY / 2;
    const growth = (x * delta.x + y * delta.y) / (x * x + y * y);
    const size = rotatedSize(bounds.width * transform.scaleX, bounds.height * transform.scaleY, transform.angle);
    const maxRatio = Math.min(8 / transform.scaleX, 8 / transform.scaleY, roomWidth / size.width, roomHeight / size.height);
    if (maxRatio <= 0) return transform;
    const minRatio = Math.max(minX / transform.scaleX, minY / transform.scaleY);
    const ratio = clamp(1 + growth, Math.min(minRatio, maxRatio), maxRatio);
    return { ...transform, scaleX: transform.scaleX * ratio, scaleY: transform.scaleY * ratio };
  }
  const scaleX = clamp(transform.scaleX + signX * delta.x / spanX, minX, 8);
  const scaleY = clamp(transform.scaleY + signY * delta.y / bounds.height, minY, 8);
  const shift = rotate(signX * spanX * (scaleX - transform.scaleX) / 2,
    signY * bounds.height * (scaleY - transform.scaleY) / 2, transform.angle);
  return boundTransform({ ...transform, scaleX, scaleY, dx: transform.dx + shift.x, dy: transform.dy + shift.y }, bounds, page);
}
