/**
 * Snap a coarse subject matte to the photo's real edges (guided image filter, He et al.).
 *
 * The filter coefficients are solved at a reduced working size and applied at the
 * guide's full size, which keeps memory small enough for phones.
 */

export type MatteSource = {
  data: Float32Array | Uint8Array;
  width: number;
  height: number;
  /** 1 for 0–1 floats, 255 for bytes */
  scale: number;
};

export type GuideImage = {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels: number;
};

type RefineOptions = {
  /** Filter radius at the working size */
  radius?: number;
  eps?: number;
  workEdge?: number;
  /** Steepen the soft edge around 0.5 (1 = unchanged) */
  contrast?: number;
};

function boxMean(
  src: Float32Array,
  width: number,
  height: number,
  radius: number,
  out: Float32Array,
  rowMeans: Float32Array,
  columnSums: Float64Array
) {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = 0; x <= Math.min(radius, width - 1); x++) sum += src[row + x];
    for (let x = 0; x < width; x++) {
      const count = Math.min(x + radius, width - 1) - Math.max(x - radius, 0) + 1;
      rowMeans[row + x] = sum / count;
      if (x + radius + 1 < width) sum += src[row + x + radius + 1];
      if (x - radius >= 0) sum -= src[row + x - radius];
    }
  }

  columnSums.fill(0);
  for (let y = 0; y <= Math.min(radius, height - 1); y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) columnSums[x] += rowMeans[row + x];
  }
  for (let y = 0; y < height; y++) {
    const count = Math.min(y + radius, height - 1) - Math.max(y - radius, 0) + 1;
    const row = y * width;
    for (let x = 0; x < width; x++) out[row + x] = columnSums[x] / count;
    if (y + radius + 1 < height) {
      const add = (y + radius + 1) * width;
      for (let x = 0; x < width; x++) columnSums[x] += rowMeans[add + x];
    }
    if (y - radius >= 0) {
      const remove = (y - radius) * width;
      for (let x = 0; x < width; x++) columnSums[x] -= rowMeans[remove + x];
    }
  }
}

function sampleBilinear(
  data: ArrayLike<number>,
  width: number,
  height: number,
  channels: number,
  channel: number,
  x: number,
  y: number
): number {
  const fx = Math.max(0, Math.min(width - 1, x));
  const fy = Math.max(0, Math.min(height - 1, y));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const top =
    data[(y0 * width + x0) * channels + channel] * (1 - tx) +
    data[(y0 * width + x1) * channels + channel] * tx;
  const bottom =
    data[(y1 * width + x0) * channels + channel] * (1 - tx) +
    data[(y1 * width + x1) * channels + channel] * tx;
  return top * (1 - ty) + bottom * ty;
}

/** Bilinear resize of a single-channel map; pixel centers stay aligned. */
export function resizeMap(
  source: MatteSource,
  width: number,
  height: number
): Float32Array {
  const out = new Float32Array(width * height);
  const sx = source.width / width;
  const sy = source.height / height;
  for (let y = 0; y < height; y++) {
    const srcY = (y + 0.5) * sy - 0.5;
    for (let x = 0; x < width; x++) {
      out[y * width + x] =
        sampleBilinear(
          source.data,
          source.width,
          source.height,
          1,
          0,
          (x + 0.5) * sx - 0.5,
          srcY
        ) / source.scale;
    }
  }
  return out;
}

/**
 * Returns an alpha matte (0–255) at the guide image's size whose edges follow the photo.
 */
export function refineMatte(
  guide: GuideImage,
  matte: MatteSource,
  { radius = 5, eps = 4e-4, workEdge = 512, contrast = 1.35 }: RefineOptions = {}
): Uint8Array {
  const { width: W, height: H, channels: C } = guide;
  const scale = Math.min(1, workEdge / Math.max(W, H));
  const w = Math.max(1, Math.round(W * scale));
  const h = Math.max(1, Math.round(H * scale));
  const n = w * h;
  const gx = W / w;
  const gy = H / h;

  const I = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let y = 0; y < h; y++) {
    const srcY = (y + 0.5) * gy - 0.5;
    for (let x = 0; x < w; x++) {
      const srcX = (x + 0.5) * gx - 0.5;
      const i = y * w + x;
      for (let c = 0; c < 3; c++) {
        I[c][i] = sampleBilinear(guide.data, W, H, C, Math.min(c, C - 1), srcX, srcY) / 255;
      }
    }
  }
  const p = resizeMap(matte, w, h);

  const rowMeans = new Float32Array(n);
  const columnSums = new Float64Array(w);
  const scratch = new Float32Array(n);
  const mean = (src: Float32Array) => {
    const out = new Float32Array(n);
    boxMean(src, w, h, radius, out, rowMeans, columnSums);
    return out;
  };
  const meanOfProduct = (a: Float32Array, b: Float32Array) => {
    for (let i = 0; i < n; i++) scratch[i] = a[i] * b[i];
    return mean(scratch);
  };

  const [R, G, B] = I;
  const mR = mean(R);
  const mG = mean(G);
  const mB = mean(B);
  const mP = mean(p);
  const mRR = meanOfProduct(R, R);
  const mRG = meanOfProduct(R, G);
  const mRB = meanOfProduct(R, B);
  const mGG = meanOfProduct(G, G);
  const mGB = meanOfProduct(G, B);
  const mBB = meanOfProduct(B, B);
  const mRP = meanOfProduct(R, p);
  const mGP = meanOfProduct(G, p);
  const mBP = meanOfProduct(B, p);

  // Reuse the product means as storage for the coefficients.
  const aR = mRP;
  const aG = mGP;
  const aB = mBP;
  const b = mP;
  for (let i = 0; i < n; i++) {
    const covR = mRP[i] - mR[i] * mP[i];
    const covG = mGP[i] - mG[i] * mP[i];
    const covB = mBP[i] - mB[i] * mP[i];
    const vRR = mRR[i] - mR[i] * mR[i] + eps;
    const vRG = mRG[i] - mR[i] * mG[i];
    const vRB = mRB[i] - mR[i] * mB[i];
    const vGG = mGG[i] - mG[i] * mG[i] + eps;
    const vGB = mGB[i] - mG[i] * mB[i];
    const vBB = mBB[i] - mB[i] * mB[i] + eps;

    const iRR = vGG * vBB - vGB * vGB;
    const iRG = vGB * vRB - vRG * vBB;
    const iRB = vRG * vGB - vGG * vRB;
    const iGG = vRR * vBB - vRB * vRB;
    const iGB = vRB * vRG - vRR * vGB;
    const iBB = vRR * vGG - vRG * vRG;
    const det = vRR * iRR + vRG * iRG + vRB * iRB;

    const ar = (iRR * covR + iRG * covG + iRB * covB) / det;
    const ag = (iRG * covR + iGG * covG + iGB * covB) / det;
    const ab = (iRB * covR + iGB * covG + iBB * covB) / det;
    aR[i] = ar;
    aG[i] = ag;
    aB[i] = ab;
    b[i] = mP[i] - ar * mR[i] - ag * mG[i] - ab * mB[i];
  }

  const maR = mean(aR);
  const maG = mean(aG);
  const maB = mean(aB);
  const mb = mean(b);

  const out = new Uint8Array(W * H);
  const rx = w / W;
  const ry = h / H;
  for (let y = 0; y < H; y++) {
    const lowY = (y + 0.5) * ry - 0.5;
    for (let x = 0; x < W; x++) {
      const lowX = (x + 0.5) * rx - 0.5;
      const base = (y * W + x) * C;
      const q =
        sampleBilinear(maR, w, h, 1, 0, lowX, lowY) * (guide.data[base] / 255) +
        sampleBilinear(maG, w, h, 1, 0, lowX, lowY) *
          (guide.data[base + Math.min(1, C - 1)] / 255) +
        sampleBilinear(maB, w, h, 1, 0, lowX, lowY) *
          (guide.data[base + Math.min(2, C - 1)] / 255) +
        sampleBilinear(mb, w, h, 1, 0, lowX, lowY);
      const alpha = (q - 0.5) * contrast + 0.5;
      out[y * W + x] = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
    }
  }
  return out;
}
