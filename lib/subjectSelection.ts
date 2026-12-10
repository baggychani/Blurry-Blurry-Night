import type { SubjectMask } from "./webglComposite";
import type { InferenceMap } from "./imageInferenceProtocol";

export type RatioPoint = { xRatio: number; yRatio: number };
export type RatioBox = { xMin: number; yMin: number; xMax: number; yMax: number };

type Component = {
  size: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};

const MIN_MATTE_COVERAGE = 0.45;
const MATTE_EDGE_MARGIN = 3;
const MIN_COMPONENT_SIZE = 4;
const labelCache = new WeakMap<
  SubjectMask,
  { labels: Int32Array; components: Component[] }
>();

function labelMatte(mask: SubjectMask) {
  const cached = labelCache.get(mask);
  if (cached) return cached;
  const { data, width, height } = mask;
  const labels = new Int32Array(data.length);
  const queue = new Int32Array(data.length);
  const components: Component[] = [];
  let label = 0;

  for (let seed = 0; seed < data.length; seed++) {
    if (!data[seed] || labels[seed]) continue;

    label++;
    labels[seed] = label;
    queue[0] = seed;
    let size = 1;
    let left = width;
    let right = 0;
    let top = height;
    let bottom = 0;
    const enqueue = (index: number) => {
      if (data[index] && !labels[index]) {
        labels[index] = label;
        queue[size++] = index;
      }
    };

    for (let head = 0; head < size; head++) {
      const index = queue[head];
      const x = index % width;
      const y = (index / width) | 0;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      if (x > 0) enqueue(index - 1);
      if (x < width - 1) enqueue(index + 1);
      if (y > 0) enqueue(index - width);
      if (y < height - 1) enqueue(index + width);
    }

    components.push({ size, left, right, top, bottom });
  }

  const result = { labels, components };
  labelCache.set(mask, result);
  return result;
}

export function buildInitialSubjectMask(matte: InferenceMap): SubjectMask | null {
  const { width, height } = matte;
  const count = width * height;
  if (!count || matte.data.length !== count) return null;

  const data = Uint8Array.from(matte.data, (alpha) => Number(alpha >= 128));
  const { labels, components } = labelMatte({
    data,
    softData: matte.data,
    width,
    height,
  });
  const largest = components.reduce(
    (size, component) => Math.max(size, component.size),
    0
  );
  const minSize = Math.max(count * 0.005, largest * 0.07);
  const keep = Uint8Array.from(components, ({ size }) => Number(size >= minSize));
  const softData = new Uint8Array(count);
  let coverage = 0;
  let confident = 0;
  const isKept = (i: number) => keep[labels[i] - 1] === 1;

  for (let i = 0; i < count; i++) {
    if (isKept(i)) {
      coverage++;
      if (matte.data[i] >= 200) confident++;
      softData[i] = matte.data[i];
    } else if (!labels[i] && matte.data[i] >= 16) {
      const x = i % width;
      if (
        (x > 0 && isKept(i - 1)) ||
        (x < width - 1 && isKept(i + 1)) ||
        (i >= width && isKept(i - width)) ||
        (i < count - width && isKept(i + width))
      ) {
        softData[i] = matte.data[i];
      }
    }
    data[i] = keep[labels[i] - 1] ?? 0;
  }

  if (coverage < count * 0.005 || coverage > count * 0.8 || confident < coverage * 0.55) {
    return null;
  }
  return { data, softData, width, height };
}

function boxBounds(box: RatioBox, width: number, height: number) {
  return {
    x0: Math.max(0, Math.floor(box.xMin * width)),
    y0: Math.max(0, Math.floor(box.yMin * height)),
    x1: Math.min(width, Math.ceil(box.xMax * width)),
    y1: Math.min(height, Math.ceil(box.yMax * height)),
  };
}

export function selectMatteSubject(
  matte: SubjectMask,
  selection: RatioPoint | RatioBox
): SubjectMask | null {
  const { width, height } = matte;
  const { labels, components } = labelMatte(matte);
  let selected = 0;
  if ("xRatio" in selection) {
    const x = Math.round(selection.xRatio * (width - 1));
    const y = Math.round(selection.yRatio * (height - 1));
    selected = labels[y * width + x];
  } else {
    const { x0, x1, y0, y1 } = boxBounds(selection, width, height);
    const hits = new Uint32Array(components.length + 1);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) hits[labels[y * width + x]]++;
    }
    let best = 0;
    components.forEach(({ size }, index) => {
      const label = index + 1;
      const coverage = hits[label] / size;
      const score = hits[label] * coverage;
      if (coverage >= MIN_MATTE_COVERAGE && score > best) {
        selected = label;
        best = score;
      }
    });
  }

  const component = components[selected - 1];
  if (!component || component.size < MIN_COMPONENT_SIZE) return null;

  const data = new Uint8Array(labels.length);
  const softData = new Uint8Array(labels.length);
  const nearSelected = (x: number, y: number) => {
    for (
      let row = Math.max(0, y - MATTE_EDGE_MARGIN);
      row <= Math.min(height - 1, y + MATTE_EDGE_MARGIN);
      row++
    ) {
      for (
        let col = Math.max(0, x - MATTE_EDGE_MARGIN);
        col <= Math.min(width - 1, x + MATTE_EDGE_MARGIN);
        col++
      ) {
        if (labels[row * width + col] === selected) return true;
      }
    }
    return false;
  };

  for (
    let y = Math.max(0, component.top - MATTE_EDGE_MARGIN);
    y <= Math.min(height - 1, component.bottom + MATTE_EDGE_MARGIN);
    y++
  ) {
    for (
      let x = Math.max(0, component.left - MATTE_EDGE_MARGIN);
      x <= Math.min(width - 1, component.right + MATTE_EDGE_MARGIN);
      x++
    ) {
      const i = y * width + x;
      if (labels[i] === selected) {
        data[i] = 1;
        softData[i] = matte.softData[i];
      } else if (!labels[i] && matte.softData[i] > 0 && nearSelected(x, y)) {
        softData[i] = matte.softData[i];
      }
    }
  }
  return { data, softData, width, height };
}

/** Accept the complete region only when most of its area belongs to the selection. */
export function maskFitsBox(mask: SubjectMask, box: RatioBox): boolean {
  const { width, height, data } = mask;
  const { x0, x1, y0, y1 } = boxBounds(box, width, height);
  let total = 0;
  let inside = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!data[y * width + x]) continue;
      total++;
      if (x >= x0 && x < x1 && y >= y0 && y < y1) inside++;
    }
  }
  return total > 0 && inside / total >= 0.6;
}
