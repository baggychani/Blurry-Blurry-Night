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
const MIN_COMPONENT_SIZE = 4;
/** Share of a component that must sit inside the dragged box (box grown by BOX_SLACK). */
const MIN_INSIDE_BOX = 0.5;
const BOX_SLACK = 0.04;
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

/** Binary dilation with a square window (separable running counts). */
function dilate(source: Uint8Array, width: number, height: number, radius: number) {
  const rows = new Uint8Array(source.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let count = 0;
    for (let x = 0; x <= Math.min(radius, width - 1); x++) count += source[row + x];
    for (let x = 0; x < width; x++) {
      rows[row + x] = count > 0 ? 1 : 0;
      if (x + radius + 1 < width) count += source[row + x + radius + 1];
      if (x - radius >= 0) count -= source[row + x - radius];
    }
  }
  const out = new Uint8Array(source.length);
  const counts = new Int32Array(width);
  for (let y = 0; y <= Math.min(radius, height - 1); y++) {
    for (let x = 0; x < width; x++) counts[x] += rows[y * width + x];
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) out[y * width + x] = counts[x] > 0 ? 1 : 0;
    if (y + radius + 1 < height) {
      for (let x = 0; x < width; x++) counts[x] += rows[(y + radius + 1) * width + x];
    }
    if (y - radius >= 0) {
      for (let x = 0; x < width; x++) counts[x] -= rows[(y - radius) * width + x];
    }
  }
  return out;
}

/**
 * Keep the chosen regions of a soft matte. The soft edge around kept regions is
 * preserved (a few pixels wide) so the outline and the blur boundary stay smooth.
 */
function keepComponents(
  matte: InferenceMap,
  choose: (components: Component[], labels: Int32Array) => Uint8Array | null
): SubjectMask | null {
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
  const keep = choose(components, labels);
  if (!keep) return null;

  for (let i = 0; i < count; i++) data[i] = labels[i] ? keep[labels[i] - 1] : 0;
  const fringe = dilate(data, width, height, Math.max(2, Math.round(Math.max(width, height) / 220)));
  const softData = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const removed = labels[i] && !keep[labels[i] - 1];
    if (fringe[i] && !removed) softData[i] = matte.data[i];
  }
  return { data, softData, width, height };
}

export function buildInitialSubjectMask(matte: InferenceMap): SubjectMask | null {
  const count = matte.width * matte.height;
  const mask = keepComponents(matte, (components) => {
    const largest = components.reduce(
      (size, component) => Math.max(size, component.size),
      0
    );
    const minSize = Math.max(count * 0.005, largest * 0.07);
    return Uint8Array.from(components, ({ size }) => Number(size >= minSize));
  });
  if (!mask) return null;

  let coverage = 0;
  let confident = 0;
  for (let i = 0; i < count; i++) {
    if (!mask.data[i]) continue;
    coverage++;
    if (matte.data[i] >= 200) confident++;
  }
  if (coverage < count * 0.005 || coverage > count * 0.8 || confident < coverage * 0.55) {
    return null;
  }
  return mask;
}

/** Turn the object found for a drag or tap into a subject mask. */
export function buildPromptedSubjectMask(
  matte: InferenceMap,
  selection: RatioPoint | RatioBox
): SubjectMask | null {
  const { width, height } = matte;
  return keepComponents(matte, (components, labels) => {
    if (!components.length) return null;
    const keep = new Uint8Array(components.length);

    if ("xRatio" in selection) {
      const x = Math.round(selection.xRatio * (width - 1));
      const y = Math.round(selection.yRatio * (height - 1));
      let chosen = labels[y * width + x] - 1;
      if (chosen < 0) {
        chosen = components.reduce(
          (best, { size }, index) => (size > components[best].size ? index : best),
          0
        );
      }
      keep[chosen] = 1;
      return keep;
    }

    const x0 = Math.floor((selection.xMin - BOX_SLACK) * width);
    const x1 = Math.ceil((selection.xMax + BOX_SLACK) * width);
    const y0 = Math.floor((selection.yMin - BOX_SLACK) * height);
    const y1 = Math.ceil((selection.yMax + BOX_SLACK) * height);
    const inside = new Uint32Array(components.length + 1);
    for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) {
        inside[labels[y * width + x]]++;
      }
    }
    let largest = 0;
    components.forEach(({ size }, index) => {
      if (inside[index + 1] >= size * MIN_INSIDE_BOX) largest = Math.max(largest, size);
    });
    if (!largest) return null;
    components.forEach(({ size }, index) => {
      if (inside[index + 1] >= size * MIN_INSIDE_BOX && size >= largest * 0.15) {
        keep[index] = 1;
      }
    });
    return keep;
  });
}

/**
 * A point on the subject inside the box, for the object finder. The box center is used
 * unless it misses the automatic matte while the matte fills a good part of the box.
 */
export function findBoxAnchor(mask: SubjectMask | null, box: RatioBox): RatioPoint | undefined {
  if (!mask) return undefined;
  const { width, height, data } = mask;
  const cx = ((box.xMin + box.xMax) / 2) * width;
  const cy = ((box.yMin + box.yMax) / 2) * height;
  if (data[Math.round(cy) * width + Math.round(cx)]) return undefined;

  const { x0, x1, y0, y1 } = boxBounds(box, width, height);
  let covered = 0;
  let nearest = Infinity;
  let anchor: RatioPoint | undefined;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!data[y * width + x]) continue;
      covered++;
      const distance = (x - cx) ** 2 + (y - cy) ** 2;
      if (distance < nearest) {
        nearest = distance;
        anchor = { xRatio: (x + 0.5) / width, yRatio: (y + 0.5) / height };
      }
    }
  }
  return covered >= (x1 - x0) * (y1 - y0) * 0.15 ? anchor : undefined;
}

function boxBounds(box: RatioBox, width: number, height: number) {
  return {
    x0: Math.max(0, Math.floor(box.xMin * width)),
    y0: Math.max(0, Math.floor(box.yMin * height)),
    x1: Math.min(width, Math.ceil(box.xMax * width)),
    y1: Math.min(height, Math.ceil(box.yMax * height)),
  };
}

/** Fallback when the object finder is unavailable: pick a region of the automatic matte. */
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

  const keep = new Uint8Array(components.length);
  keep[selected - 1] = 1;
  return keepComponents(
    { data: matte.softData, width, height },
    () => keep
  );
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
