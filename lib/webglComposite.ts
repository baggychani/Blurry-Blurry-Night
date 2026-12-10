import { downloadCanvas } from "./canvasComposite";
import { getImageSize, resizeCanvas } from "./previewSize";

export { downloadCanvas };

export interface SubjectMask {
  data: Uint8Array; // 1 = 피사체(블러 차단), 0 = 배경 (binary)
  softData: Uint8Array; // 0–255 soft edge (JBU 마스크 가이드용)
  width: number;
  height: number;
}

export interface CompositeOptions {
  image: HTMLImageElement;
  depthData: Uint8Array;
  depthWidth: number;
  depthHeight: number;
  blurRadius: number;
  bokehShape?: number;
  /** 초점 범위 [왼쪽%, 오른쪽%] 0~100. 왼쪽=가까움, 오른쪽=멀. 이 구간(깊이) 안은 선명 */
  focusRange?: [number, number];
  /** true: 초점 슬라이더 드래그 중 저해상도 블러(발열·렉 완화) */
  blurInteractive?: boolean;
  maxOutputEdge?: number;
  focusFeather?: number;
  /**
   * 피사체 마스크(자동 선택 또는 사용자가 고른 것). 있으면 피사체만 선명하게 남기고
   * 나머지는 깊이가 피사체와 비슷해도 흐린다.
   */
  subjectMask?: SubjectMask | null;
}

const MAX_WEBGL_INPUT_EDGE = 1024;
/** 초점 조절 중 블러 패스 긴 변 상한 */
const INTERACTIVE_BLUR_MAX_EDGE = 768;
const BLUR_SLIDER_MAX = 30;
const FINAL_LENS_BLUR_SAMPLES = 96;
const INTERACTIVE_LENS_BLUR_SAMPLES = 40;

/**
 * JBU 캐시: depthData 레퍼런스 + maskRef가 둘 다 일치할 때만 재사용.
 * maskRef가 바뀌면(새 탭) 재계산하여 Mask-Guided JBU 결과를 갱신한다.
 */
const jbuCache = new WeakMap<
  Uint8Array,
  WeakMap<
    HTMLCanvasElement,
    { canvas: HTMLCanvasElement; maskRef: HTMLCanvasElement | null }
  >
>();
const maskTextureCanvasCache = new WeakMap<SubjectMask, Map<string, HTMLCanvasElement>>();
const subjectLockCanvasCache = new WeakMap<SubjectMask, Map<string, HTMLCanvasElement>>();
const downscaledImageCache = new WeakMap<
  HTMLImageElement,
  Map<number, { canvas: HTMLCanvasElement; scale: number }>
>();
const lensBlurCache = new WeakMap<Uint8Array, Map<string, HTMLCanvasElement>>();
const alphaMaskCache = new WeakMap<HTMLCanvasElement, Map<string, HTMLCanvasElement>>();
const canvasCacheIds = new WeakMap<HTMLCanvasElement, number>();
let nextCanvasCacheId = 1;
const MAX_GPU_RESULT_CACHE_ENTRIES = 24;

function evictOldestIfNeeded<K, V>(map: Map<K, V>, maxEntries: number): void {
  if (map.size <= maxEntries) return;
  const oldestKey = map.keys().next().value;
  if (oldestKey !== undefined) map.delete(oldestKey);
}

function getCanvasCacheId(canvas: HTMLCanvasElement | null): number {
  if (!canvas) return 0;
  const cached = canvasCacheIds.get(canvas);
  if (cached) return cached;

  const id = nextCanvasCacheId++;
  canvasCacheIds.set(canvas, id);
  return id;
}

/** 저장용 원본 크기 캔버스는 수십 MB라 캐시하지 않는다. */
const MAX_CACHED_MASK_PIXELS = 2048 * 2048;

function getCachedMaskCanvas(
  cache: WeakMap<SubjectMask, Map<string, HTMLCanvasElement>>,
  mask: SubjectMask,
  targetW: number,
  targetH: number,
  factory: () => HTMLCanvasElement,
  variant = ""
): HTMLCanvasElement {
  if (targetW * targetH > MAX_CACHED_MASK_PIXELS) return factory();
  const key = `${targetW}x${targetH}${variant}`;
  let bySize = cache.get(mask);
  if (!bySize) {
    bySize = new Map();
    cache.set(mask, bySize);
  }

  const cached = bySize.get(key);
  if (cached) return cached;

  const canvas = factory();
  bySize.set(key, canvas);
  return canvas;
}

/** 타일링 필름 그레인 (블러 레이어만, 풀 해상도 getImageData 없음) */
let grainTileCanvas: HTMLCanvasElement | null = null;

function getGrainTileCanvas(): HTMLCanvasElement {
  if (grainTileCanvas) return grainTileCanvas;
  const sz = 256;
  const c = makeCanvas(sz, sz);
  const g = c.getContext("2d")!;
  const img = g.createImageData(sz, sz);
  const d = img.data;
  for (let i = 0; i < sz * sz; i++) {
    const v = 85 + Math.floor(Math.random() * 171);
    const b = i * 4;
    d[b] = d[b + 1] = d[b + 2] = v;
    d[b + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  grainTileCanvas = c;
  return c;
}

/** 블러 레이어에만 미세 그레인 (인터랙티브 모드에서는 생략) */
function applyFilmGrainToBlurLayer(
  blurCtx: CanvasRenderingContext2D,
  w: number,
  h: number,
  blurInteractive: boolean
): void {
  if (blurInteractive) return;
  const tile = getGrainTileCanvas();
  blurCtx.save();
  blurCtx.globalAlpha = 0.028;
  blurCtx.globalCompositeOperation = "overlay";
  const tw = tile.width;
  const th = tile.height;
  for (let y = 0; y < h; y += th) {
    for (let x = 0; x < w; x += tw) {
      blurCtx.drawImage(tile, x, y);
    }
  }
  blurCtx.restore();
}

/** UI: 왼쪽=가까움(깊이 큼), 오른쪽=멀(깊이 작음) → 셰이더용 [u.x=먼쪽, u.y=가까운쪽] */
function focusRangeUiToDepthBounds(ui: [number, number]): [number, number] {
  const [leftPct, rightPct] = ui;
  return [(100 - rightPct) / 100, (100 - leftPct) / 100];
}

function focusFeatherToEdgeZone(focusFeather: number): number {
  const t = Math.max(0, Math.min(100, focusFeather)) / 100;
  return 0.025 + t * 0.12;
}

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/**
 * WebGL 캔버스 내용을 2D 캔버스로 복사한다.
 * 패스의 gl 컨텍스트는 다음 호출에서 재사용되며 다시 그려지므로, 합성·캐시에는
 * 반드시 이 스냅샷(복사본)만 사용해야 한다.
 */
function snapshotWebGLCanvasTo2D(glCanvas: HTMLCanvasElement): HTMLCanvasElement {
  const snap = makeCanvas(glCanvas.width, glCanvas.height);
  const c = snap.getContext("2d")!;
  c.drawImage(glCanvas, 0, 0);
  return snap;
}

function turboLikeColor(t: number): [number, number, number] {
  const stops: Array<[number, number, number, number]> = [
    [0.0, 48, 18, 59],
    [0.2, 50, 100, 190],
    [0.4, 40, 200, 220],
    [0.6, 100, 220, 80],
    [0.8, 245, 180, 40],
    [1.0, 230, 55, 35],
  ];

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const localT = (t - a[0]) / (b[0] - a[0]);
      return [
        Math.round(a[1] + (b[1] - a[1]) * localT),
        Math.round(a[2] + (b[2] - a[2]) * localT),
        Math.round(a[3] + (b[3] - a[3]) * localT),
      ];
    }
  }

  return [230, 55, 35];
}

export type DrawMaskOverlayOptions = {
  /**
   * 픽셀 루프·getImageData를 이 긴 변 이하로 제한 (드래그 중 프리뷰용).
   * 미설정이면 원본 풀 해상도.
   */
  maxProcessingEdge?: number;
  subjectMask?: SubjectMask | null;
};

export function drawMaskOverlay(
  outCanvas: HTMLCanvasElement,
  image: HTMLImageElement,
  depthData: Uint8Array,
  depthWidth: number,
  depthHeight: number,
  focusRange: [number, number] = [0, 100],
  opts?: DrawMaskOverlayOptions
): void {
  try {
    renderDepthMapOverlayWebGL(
      outCanvas,
      image,
      depthData,
      depthWidth,
      depthHeight,
      focusRange,
      opts?.maxProcessingEdge
    );
  } catch (e) {
    console.warn("[drawMaskOverlay] WebGL overlay failed, CPU fallback", e);
    drawMaskOverlayCpu(
      outCanvas,
      image,
      depthData,
      depthWidth,
      depthHeight,
      focusRange,
      opts
    );
  }
  if (opts?.subjectMask) {
    const { width, height } = outCanvas;
    const tint = makeCanvas(width, height);
    const ctx = tint.getContext("2d")!;
    ctx.fillStyle = "rgba(56, 189, 248, 0.6)";
    ctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(buildSubjectLockCanvas(opts.subjectMask, width, height), 0, 0);
    outCanvas.getContext("2d")?.drawImage(tint, 0, 0);
  }
}

function compileShader(
  gl: WebGLRenderingContext,
  type: number,
  source: string
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error("WebGL shader creation failed");
  }

  gl.shaderSource(shader, source);
  gl.compileShader(shader);

  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? "Unknown shader compile error";
    gl.deleteShader(shader);
    throw new Error(info);
  }

  return shader;
}

function createProgram(
  gl: WebGLRenderingContext,
  vertexSource: string,
  fragmentSource: string
): WebGLProgram {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (!program) {
    throw new Error("WebGL program creation failed");
  }

  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) ?? "Unknown program link error";
    gl.deleteProgram(program);
    throw new Error(info);
  }

  return program;
}

const QUAD_VERTEX_SOURCE = `
  attribute vec2 a_position;
  attribute vec2 a_texCoord;
  varying vec2 v_texCoord;
  void main() {
    gl_Position = vec4(a_position, 0.0, 1.0);
    v_texCoord = a_texCoord;
  }
`;

const QUAD_VERTICES = new Float32Array([
  -1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, -1, 1, 0, 1, 1, -1, 1, 0, 1, 1, 1, 1,
]);

/**
 * 셰이더 컴파일·WebGL 컨텍스트 생성은 프레임마다 반복하기엔 비용이 크다
 * (특히 모바일 GPU 드라이버). 패스 종류(key)별로 컨텍스트·프로그램·정점버퍼·
 * 텍스처 객체를 한 번만 만들어 재사용하고, 매 호출은 캔버스 크기·텍스처
 * 내용·uniform만 갱신한다. 드래그 중 반복 호출되는 렌즈블러/알파마스크/JBU가
 * 모두 이 레지스트리를 통해 컨텍스트를 공유한다.
 */
type WebGLPass = {
  gl: WebGLRenderingContext;
  canvas: HTMLCanvasElement;
  program: WebGLProgram;
  buffer: WebGLBuffer;
  positionLoc: number;
  texCoordLoc: number;
  textures: Map<string, WebGLTexture>;
  textureSources: Map<string, TexImageSource>;
};

const passRegistry = new Map<string, WebGLPass>();

function getPass(
  key: string,
  fragmentSource: string,
  contextAttribs: WebGLContextAttributes
): WebGLPass | null {
  const cached = passRegistry.get(key);
  if (cached && !cached.gl.isContextLost()) return cached;
  if (cached) passRegistry.delete(key);

  const canvas = makeCanvas(1, 1);
  const gl = canvas.getContext("webgl", contextAttribs);
  if (!gl) return null;

  let program: WebGLProgram;
  try {
    program = createProgram(gl, QUAD_VERTEX_SOURCE, fragmentSource);
  } catch (e) {
    console.warn(`[WebGL] "${key}" 프로그램 컴파일 실패`, e);
    return null;
  }

  const buffer = gl.createBuffer();
  if (!buffer) return null;
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);

  const positionLoc = gl.getAttribLocation(program, "a_position");
  const texCoordLoc = gl.getAttribLocation(program, "a_texCoord");

  const pass: WebGLPass = {
    gl,
    canvas,
    program,
    buffer,
    positionLoc,
    texCoordLoc,
    textures: new Map(),
    textureSources: new Map(),
  };
  passRegistry.set(key, pass);
  return pass;
}

function getPassTexture(pass: WebGLPass, name: string): WebGLTexture {
  let tex = pass.textures.get(name);
  if (!tex) {
    const created = pass.gl.createTexture();
    if (!created) throw new Error("WebGL texture creation failed");
    tex = created;
    pass.textures.set(name, tex);
  }
  return tex;
}

function bindQuadGeometry(pass: WebGLPass): void {
  const { gl, buffer, positionLoc, texCoordLoc } = pass;
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const stride = 4 * Float32Array.BYTES_PER_ELEMENT;
  gl.enableVertexAttribArray(positionLoc);
  gl.vertexAttribPointer(positionLoc, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(texCoordLoc);
  gl.vertexAttribPointer(
    texCoordLoc,
    2,
    gl.FLOAT,
    false,
    stride,
    2 * Float32Array.BYTES_PER_ELEMENT
  );
}

function setupClampedLinearTexture(gl: WebGLRenderingContext): void {
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
}

function bindSourceTexture(
  pass: WebGLPass,
  key: string,
  unit: number,
  source: TexImageSource
) {
  const { gl } = pass;
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, getPassTexture(pass, key));
  if (pass.textureSources.get(key) === source) return;
  setupClampedLinearTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  pass.textureSources.set(key, source);
}

function createDownscaledCanvas(
  image: HTMLImageElement,
  maxInputEdge: number = MAX_WEBGL_INPUT_EDGE
): {
  canvas: HTMLCanvasElement;
  scale: number;
} {
  const cachedByEdge = downscaledImageCache.get(image);
  const cached = cachedByEdge?.get(maxInputEdge);
  if (cached) return cached;

  const W = image.naturalWidth;
  const H = image.naturalHeight;
  const longEdge = Math.max(W, H);
  const scale = longEdge > maxInputEdge ? maxInputEdge / longEdge : 1;
  const scaledW = Math.max(1, Math.round(W * scale));
  const scaledH = Math.max(1, Math.round(H * scale));
  const canvas = makeCanvas(scaledW, scaledH);
  const ctx = canvas.getContext("2d")!;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, scaledW, scaledH);

  const result = { canvas, scale };
  let byEdge = cachedByEdge;
  if (!byEdge) {
    byEdge = new Map();
    downscaledImageCache.set(image, byEdge);
  }
  byEdge.set(maxInputEdge, result);
  return result;
}

function createDepthTextureCanvas(
  depthData: Uint8Array,
  depthWidth: number,
  depthHeight: number
): HTMLCanvasElement {
  const canvas = makeCanvas(depthWidth, depthHeight);
  const ctx = canvas.getContext("2d")!;
  const imageData = ctx.createImageData(depthWidth, depthHeight);

  for (let i = 0; i < depthWidth * depthHeight; i++) {
    const val = depthData[i] ?? 0;
    const base = i * 4;
    imageData.data[base] = val;
    imageData.data[base + 1] = val;
    imageData.data[base + 2] = val;
    imageData.data[base + 3] = 255;
  }

  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

const DEPTH_OVERLAY_FRAGMENT_SOURCE = `
  precision highp float;
  uniform sampler2D u_image;
  uniform sampler2D u_depthMap;
  uniform vec2 u_focusRange;
  varying vec2 v_texCoord;

  vec3 turboMap(float x) {
    x = clamp(x, 0.0, 1.0);
    vec3 c0 = vec3(0.188235, 0.070588, 0.231373);
    vec3 c1 = vec3(0.196078, 0.392157, 0.745098);
    vec3 c2 = vec3(0.156863, 0.784314, 0.862745);
    vec3 c3 = vec3(0.392157, 0.862745, 0.313725);
    vec3 c4 = vec3(0.960784, 0.705882, 0.156863);
    vec3 c5 = vec3(0.901961, 0.215686, 0.137255);
    float u = x * 5.0;
    if (u < 1.0) return mix(c0, c1, u);
    if (u < 2.0) return mix(c1, c2, u - 1.0);
    if (u < 3.0) return mix(c2, c3, u - 2.0);
    if (u < 4.0) return mix(c3, c4, u - 3.0);
    return mix(c4, c5, u - 4.0);
  }

  void main() {
    float depth = texture2D(u_depthMap, v_texCoord).r;
    vec3 turbo = turboMap(depth);
    vec3 base = texture2D(u_image, v_texCoord).rgb;
    bool inFocus = depth >= u_focusRange.x && depth <= u_focusRange.y;
    float overlayAlpha = inFocus ? 0.784314 : 0.215686;
    vec3 outRgb = mix(base, turbo, overlayAlpha);
    gl_FragColor = vec4(outRgb, 1.0);
  }
`;

/** 거리 맵 컬러 오버레이: GPU 풀스크린(슬라이더 실시간 60fps), 컨텍스트·프로그램은 재사용 */
function renderDepthMapOverlayWebGL(
  outCanvas: HTMLCanvasElement,
  image: HTMLImageElement,
  depthData: Uint8Array,
  depthWidth: number,
  depthHeight: number,
  focusRange: [number, number],
  maxEdge?: number
): void {
  const { width: W, height: H } = getImageSize(image, maxEdge);
  const guide = maxEdge ? createDownscaledCanvas(image, maxEdge).canvas : image;

  const pass = getPass("depthOverlay", DEPTH_OVERLAY_FRAGMENT_SOURCE, {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
  });

  if (!pass) {
    throw new Error("WebGL is not available");
  }

  const { gl, canvas: glCanvas, program } = pass;
  resizeCanvas(glCanvas, W, H);
  gl.useProgram(program);
  gl.viewport(0, 0, W, H);
  bindQuadGeometry(pass);

  bindSourceTexture(pass, "image", 0, guide);

  const depthCanvas = createDepthTextureCanvas(depthData, depthWidth, depthHeight);
  const depthTex = getPassTexture(pass, "depth");
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, depthTex);
  setupClampedLinearTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, depthCanvas);

  const imageLoc = gl.getUniformLocation(program, "u_image");
  const depthLoc = gl.getUniformLocation(program, "u_depthMap");
  const focusLoc = gl.getUniformLocation(program, "u_focusRange");
  const [dFar, dNear] = focusRangeUiToDepthBounds(focusRange);

  gl.uniform1i(imageLoc, 0);
  gl.uniform1i(depthLoc, 1);
  gl.uniform2f(focusLoc, dFar, dNear);

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  resizeCanvas(outCanvas, W, H);
  const outCtx = outCanvas.getContext("2d")!;
  outCtx.clearRect(0, 0, W, H);
  outCtx.drawImage(glCanvas, 0, 0);
}

function drawMaskOverlayCpu(
  outCanvas: HTMLCanvasElement,
  image: HTMLImageElement,
  depthData: Uint8Array,
  depthWidth: number,
  depthHeight: number,
  focusRange: [number, number],
  opts?: DrawMaskOverlayOptions
): void {
  const { width: W, height: H } = getImageSize(image, opts?.maxProcessingEdge);
  resizeCanvas(outCanvas, W, H);

  const ctx = outCanvas.getContext("2d")!;
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(image, 0, 0, W, H);

  const pw = W;
  const ph = H;

  const depthCanvas = createDepthTextureCanvas(depthData, depthWidth, depthHeight);
  const scaledDepthCanvas = makeCanvas(pw, ph);
  const scaledDepthCtx = scaledDepthCanvas.getContext("2d")!;
  scaledDepthCtx.imageSmoothingEnabled = true;
  scaledDepthCtx.imageSmoothingQuality = "high";
  scaledDepthCtx.drawImage(depthCanvas, 0, 0, pw, ph);

  const depthPixels = scaledDepthCtx.getImageData(0, 0, pw, ph);
  const overlay = scaledDepthCtx.createImageData(pw, ph);

  const [dFar, dNear] = focusRangeUiToDepthBounds(focusRange);
  const pixelCount = pw * ph;

  for (let i = 0; i < pixelCount; i++) {
    const depth = depthPixels.data[i * 4] / 255;
    const [r, g, b] = turboLikeColor(depth);
    const base = i * 4;
    const inFocus = depth >= dFar && depth <= dNear;
    overlay.data[base] = r;
    overlay.data[base + 1] = g;
    overlay.data[base + 2] = b;
    overlay.data[base + 3] = inFocus ? 200 : 55;
  }

  const overlayCanvas = makeCanvas(pw, ph);
  overlayCanvas.getContext("2d")!.putImageData(overlay, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(overlayCanvas, 0, 0, pw, ph, 0, 0, W, H);
}

/**
 * Mask-Guided Joint Bilateral Upsampling (JBU) — 1-pass WebGL
 *
 * 저해상도 깊이 맵을 고해상도 컬러 이미지(guide)의 엣지에 맞춰 업샘플.
 * 5×5 커널: 공간 가우시안 × 컬러 유사도 가우시안 × 마스크 경계 가중치.
 * maskCanvas가 제공되면 전경/배경 depth 값이 경계를 넘어 누출되는 현상을 방지한다.
 * (논문 Fig. 2(e) layered compositing을 WebGL 단패스로 근사)
 *
 * @param rawDepthCanvas  AI 모델 원본 저해상도 깊이 캔버스
 * @param guideCanvas     업샘플 목표 해상도의 컬러 이미지 캔버스
 * @param maskCanvas      SubjectMask softData 기반 그레이스케일 캔버스 (없으면 마스크 가중치 = 1)
 * @returns               guideCanvas 해상도와 동일한 엣지 보존 깊이 캔버스
 */
// 5×5 Mask-Guided Joint Bilateral:
//   공간 가우시안(σ=1.6) × 컬러 가우시안(σ²≈0.04) × 마스크 경계 가우시안(σ²≈0.005)
// maskW: 마스크 값 차이가 0.07(≈18/255) 이상이면 가중치가 급격히 감소 →
//   전경 픽셀이 배경 depth 값을 흡수하지 못함 = 경계 누출(halo) 방지
const JBU_FRAGMENT_SOURCE = `
  precision highp float;

  uniform sampler2D u_depth;
  uniform sampler2D u_guide;
  uniform sampler2D u_mask;
  uniform vec2 u_depthSize;

  varying vec2 v_texCoord;

  void main() {
    vec3  guideCenter = texture2D(u_guide, v_texCoord).rgb;
    float maskCenter  = texture2D(u_mask,  v_texCoord).r;

    float sumDepth  = 0.0;
    float sumWeight = 0.0;

    for (int dy = -2; dy <= 2; dy++) {
      for (int dx = -2; dx <= 2; dx++) {
        vec2 offset  = vec2(float(dx), float(dy)) / u_depthSize;
        vec2 sampleUV = clamp(v_texCoord + offset, vec2(0.0), vec2(1.0));

        float d = texture2D(u_depth, sampleUV).r;
        vec3  g = texture2D(u_guide, sampleUV).rgb;
        float m = texture2D(u_mask,  sampleUV).r;

        // 공간 가우시안 (σ=1.6 → 2σ²≈5.12)
        float spatialW = exp(-float(dx*dx + dy*dy) / 5.12);

        // 컬러 가우시안 (σ²≈0.04)
        vec3  cd = guideCenter - g;
        float colorW = exp(-dot(cd, cd) / 0.04);

        // 마스크 경계 가우시안 (σ²≈0.005)
        // 마스크 값 차이가 클수록 cross-boundary 샘플 가중치 급감 → layered 분리 효과
        float maskDiff = abs(maskCenter - m);
        float maskW = exp(-maskDiff * maskDiff / 0.005);

        float w = spatialW * colorW * maskW;
        sumDepth  += d * w;
        sumWeight += w;
      }
    }

    float outDepth = sumDepth / max(sumWeight, 1e-5);
    gl_FragColor = vec4(outDepth, outDepth, outDepth, 1.0);
  }
`;

function upsampleDepthJBU(
  rawDepthCanvas: HTMLCanvasElement,
  guideCanvas: HTMLCanvasElement,
  maskCanvas: HTMLCanvasElement | null
): HTMLCanvasElement {
  const W = guideCanvas.width;
  const H = guideCanvas.height;

  const pass = getPass("jbu", JBU_FRAGMENT_SOURCE, {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
  });

  if (!pass) {
    // WebGL 없으면 단순 쌍선형 폴백
    const fb = makeCanvas(W, H);
    const fc = fb.getContext("2d")!;
    fc.imageSmoothingEnabled = true;
    fc.imageSmoothingQuality = "high";
    fc.drawImage(rawDepthCanvas, 0, 0, W, H);
    return fb;
  }

  const { gl, canvas: glCanvas, program } = pass;
  glCanvas.width = W;
  glCanvas.height = H;
  gl.useProgram(program);
  gl.viewport(0, 0, W, H);
  bindQuadGeometry(pass);

  const depthTex = getPassTexture(pass, "depth");
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, depthTex);
  setupClampedLinearTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, rawDepthCanvas);

  const guideTex = getPassTexture(pass, "guide");
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, guideTex);
  setupClampedLinearTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, guideCanvas);

  // TEXTURE2: 마스크 텍스처. 없으면 전체 흰색 1×1 텍스처(maskW = 1.0 → 기존 동작 유지)
  const maskTex = getPassTexture(pass, "mask");
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, maskTex);
  setupClampedLinearTexture(gl);
  if (maskCanvas) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, maskCanvas);
  } else {
    // 단색 흰색 1×1: maskCenter=1, maskSample=1 → maskDiff=0 → maskW=1.0
    const white = new Uint8Array([255, 255, 255, 255]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, white);
  }

  gl.uniform1i(gl.getUniformLocation(program, "u_depth"), 0);
  gl.uniform1i(gl.getUniformLocation(program, "u_guide"), 1);
  gl.uniform1i(gl.getUniformLocation(program, "u_mask"), 2);
  gl.uniform2f(
    gl.getUniformLocation(program, "u_depthSize"),
    rawDepthCanvas.width,
    rawDepthCanvas.height
  );

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  return snapshotWebGLCanvasTo2D(glCanvas);
}

function getOrComputeJBU(
  depthData: Uint8Array,
  depthWidth: number,
  depthHeight: number,
  guideCanvas: HTMLCanvasElement,
  maskCanvas: HTMLCanvasElement | null
): HTMLCanvasElement {
  let byGuide = jbuCache.get(depthData);
  if (!byGuide) {
    byGuide = new WeakMap();
    jbuCache.set(depthData, byGuide);
  }
  const cached = byGuide.get(guideCanvas);
  if (cached && cached.maskRef === maskCanvas) return cached.canvas;

  const { width: targetW, height: targetH } = guideCanvas;
  const rawDepthCanvas = createDepthTextureCanvas(depthData, depthWidth, depthHeight);
  let highRes: HTMLCanvasElement;
  try {
    highRes = upsampleDepthJBU(rawDepthCanvas, guideCanvas, maskCanvas);
  } catch (e) {
    console.warn("[JBU] failed, bilinear fallback", e);
    highRes = makeCanvas(targetW, targetH);
    const fc = highRes.getContext("2d")!;
    fc.imageSmoothingEnabled = true;
    fc.imageSmoothingQuality = "high";
    fc.drawImage(rawDepthCanvas, 0, 0, targetW, targetH);
  }

  byGuide.set(guideCanvas, { canvas: highRes, maskRef: maskCanvas });
  return highRes;
}

/**
 * 피사체가 정해져 있을 때 피사체 밖을 얼마나 흐릴지(초점 범위 밖 거리와 같은 단위).
 * - 피사체에서 떨어진 곳은 깊이가 피사체와 같아도 최소한 이만큼은 흐린다.
 *   (깊이 추정이 사람 바로 뒤 나무를 사람과 같은 거리로 보는 경우)
 * - 피사체 바로 옆이면서 깊이도 같으면 윤곽이 놓친 머리카락·손일 수 있어 흐리지 않는다.
 * - 피사체보다 확실히 뒤에 있으면 가까워도 흐린다.
 */
const SUBJECT_BACKGROUND_GLSL = `
  const float SUBJECT_BACKGROUND_FLOOR = 0.05;
  const float SUBJECT_DEPTH_TOLERANCE = 0.04;
  const float SUBJECT_BACKGROUND_GAIN = 2.0;

  uniform sampler2D u_subjectMask;
  uniform sampler2D u_subjectNear;
  uniform bool u_hasSubject;

  float subjectAt(vec2 uv) {
    return u_hasSubject ? texture2D(u_subjectMask, uv).r : 0.0;
  }

  float subjectBackground(float depth, vec2 uv, float subject, vec2 focusRange) {
    if (!u_hasSubject) return 0.0;
    float near = texture2D(u_subjectNear, uv).r;
    float center = 0.5 * (focusRange.x + focusRange.y);
    float behind =
      max(center - depth - SUBJECT_DEPTH_TOLERANCE, 0.0) * SUBJECT_BACKGROUND_GAIN;
    return max(SUBJECT_BACKGROUND_FLOOR * (1.0 - near), behind) * (1.0 - subject);
  }
`;

/** 피사체에서 이 거리(긴 변 대비) 안쪽은 깊이가 같으면 흐리지 않는다. */
const SUBJECT_NEAR_RADIUS = 0.05;
const SUBJECT_NEAR_GRID = 192;
const subjectNearCanvasCache = new WeakMap<SubjectMask, HTMLCanvasElement>();

/** 피사체 바로 옆일수록 밝은(1) 저해상도 근접도 맵. 셰이더가 선형 보간해 읽는다. */
function buildSubjectNearCanvas(mask: SubjectMask): HTMLCanvasElement {
  const cached = subjectNearCanvasCache.get(mask);
  if (cached) return cached;
  const scale = SUBJECT_NEAR_GRID / Math.max(mask.width, mask.height);
  const w = Math.max(1, Math.round(mask.width * scale));
  const h = Math.max(1, Math.round(mask.height * scale));
  const distance = new Float32Array(w * h).fill(1e9);
  for (let y = 0; y < mask.height; y++) {
    const row = Math.min(h - 1, Math.floor(y * scale)) * w;
    for (let x = 0; x < mask.width; x++) {
      if (mask.data[y * mask.width + x]) distance[row + Math.min(w - 1, Math.floor(x * scale))] = 0;
    }
  }
  const diagonal = Math.SQRT2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let d = distance[i];
      if (x > 0) d = Math.min(d, distance[i - 1] + 1);
      if (y > 0) {
        d = Math.min(d, distance[i - w] + 1);
        if (x > 0) d = Math.min(d, distance[i - w - 1] + diagonal);
        if (x < w - 1) d = Math.min(d, distance[i - w + 1] + diagonal);
      }
      distance[i] = d;
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      let d = distance[i];
      if (x < w - 1) d = Math.min(d, distance[i + 1] + 1);
      if (y < h - 1) {
        d = Math.min(d, distance[i + w] + 1);
        if (x < w - 1) d = Math.min(d, distance[i + w + 1] + diagonal);
        if (x > 0) d = Math.min(d, distance[i + w - 1] + diagonal);
      }
      distance[i] = d;
    }
  }

  const radius = SUBJECT_NEAR_RADIUS * Math.max(w, h);
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext("2d")!;
  const image = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const t = Math.min(1, distance[i] / radius);
    const near = 1 - t * t * (3 - 2 * t);
    const value = Math.round(near * 255);
    image.data[i * 4] = value;
    image.data[i * 4 + 1] = value;
    image.data[i * 4 + 2] = value;
    image.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  subjectNearCanvasCache.set(mask, canvas);
  return canvas;
}

type SubjectTextures = { mask: HTMLCanvasElement; near: HTMLCanvasElement };

function bindSubjectTextures(pass: WebGLPass, subject: SubjectTextures | null) {
  const { gl, program } = pass;
  if (subject) {
    bindSourceTexture(pass, "subject", 2, subject.mask);
    bindSourceTexture(pass, "subjectNear", 3, subject.near);
  }
  gl.uniform1i(gl.getUniformLocation(program, "u_subjectMask"), subject ? 2 : 0);
  gl.uniform1i(gl.getUniformLocation(program, "u_subjectNear"), subject ? 3 : 0);
  gl.uniform1i(gl.getUniformLocation(program, "u_hasSubject"), subject ? 1 : 0);
}

const ALPHA_MASK_FRAGMENT_SOURCE = `
  precision highp float;

  uniform sampler2D u_depthMap;
  uniform vec2 u_focusRange;
  uniform float u_edgeZone;
  ${SUBJECT_BACKGROUND_GLSL}

  varying vec2 v_texCoord;

  void main() {
    float depth = texture2D(u_depthMap, v_texCoord).r;
    float distToFocus = max(u_focusRange.x - depth, depth - u_focusRange.y);
    distToFocus = max(distToFocus, 0.0);
    float alpha = smoothstep(0.0, max(u_edgeZone, 0.001), distToFocus);
    // 피사체 밖으로 정한 흐림은 원본과 섞지 않고 바로 블러 결과를 쓴다.
    float background =
      subjectBackground(depth, v_texCoord, subjectAt(v_texCoord), u_focusRange);
    alpha = max(alpha, smoothstep(0.0, SUBJECT_BACKGROUND_FLOOR * 0.5, background));
    gl_FragColor = vec4(1.0, 1.0, 1.0, alpha);
  }
`;

/**
 * focusRange/edgeZone이 이전과 같으면(예: 블러 반경만 드래그) 결과가 동일하므로 캐시한다.
 * depthCanvas는 getOrComputeJBU 캐시가 히트하면 같은 레퍼런스를 유지하므로 WeakMap 키로 안전하다.
 */
function renderBlurAlphaMaskWebGL(
  depthCanvas: HTMLCanvasElement,
  focusRange: [number, number],
  edgeZone: number,
  subject: SubjectTextures | null
): HTMLCanvasElement {
  const cacheKey = `${focusRange[0]}|${focusRange[1]}|${edgeZone.toFixed(4)}|${getCanvasCacheId(subject?.mask ?? null)}`;
  let byParams = alphaMaskCache.get(depthCanvas);
  const cached = byParams?.get(cacheKey);
  if (cached) return cached;

  const result = computeBlurAlphaMaskWebGL(depthCanvas, focusRange, edgeZone, subject);

  if (!byParams) {
    byParams = new Map();
    alphaMaskCache.set(depthCanvas, byParams);
  }
  byParams.set(cacheKey, result);
  evictOldestIfNeeded(byParams, MAX_GPU_RESULT_CACHE_ENTRIES);
  return result;
}

function computeBlurAlphaMaskWebGL(
  depthCanvas: HTMLCanvasElement,
  focusRange: [number, number],
  edgeZone: number,
  subject: SubjectTextures | null
): HTMLCanvasElement {
  const W = depthCanvas.width;
  const H = depthCanvas.height;
  const safeEdgeZone = Math.max(0.001, edgeZone);

  const pass = getPass("alphaMask", ALPHA_MASK_FRAGMENT_SOURCE, {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
  });

  if (!pass) {
    const fallback = makeCanvas(W, H);
    const fallbackCtx = fallback.getContext("2d")!;
    const depthCtx = depthCanvas.getContext("2d")!;
    const depthPixels = depthCtx.getImageData(0, 0, W, H);
    const mask = fallbackCtx.createImageData(W, H);
    const [dFar, dNear] = focusRangeUiToDepthBounds(focusRange);

    for (let i = 0; i < W * H; i++) {
      const depth = depthPixels.data[i * 4] / 255;
      const base = i * 4;
      const distToFocus = Math.max(dFar - depth, depth - dNear, 0);
      const alpha = Math.min(1, distToFocus / safeEdgeZone);
      mask.data[base] = 255;
      mask.data[base + 1] = 255;
      mask.data[base + 2] = 255;
      mask.data[base + 3] = Math.round(alpha * 255);
    }

    const tempCanvas = makeCanvas(W, H);
    const tempCtx = tempCanvas.getContext("2d")!;
    tempCtx.putImageData(mask, 0, 0);
    fallbackCtx.filter = "blur(3px)";
    fallbackCtx.drawImage(tempCanvas, 0, 0);
    fallbackCtx.filter = "none";
    return fallback;
  }

  const { gl, canvas: glCanvas, program } = pass;
  glCanvas.width = W;
  glCanvas.height = H;
  gl.useProgram(program);
  gl.viewport(0, 0, W, H);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  bindQuadGeometry(pass);

  const depthTexture = getPassTexture(pass, "depth");
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, depthTexture);
  setupClampedLinearTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, depthCanvas);

  const depthLocation = gl.getUniformLocation(program, "u_depthMap");
  const focusRangeLocation = gl.getUniformLocation(program, "u_focusRange");
  const edgeZoneLocation = gl.getUniformLocation(program, "u_edgeZone");
  const [dFar, dNear] = focusRangeUiToDepthBounds(focusRange);

  gl.uniform1i(depthLocation, 0);
  gl.uniform2f(focusRangeLocation, dFar, dNear);
  gl.uniform1f(edgeZoneLocation, safeEdgeZone);
  bindSubjectTextures(pass, subject);

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  return snapshotWebGLCanvasTo2D(glCanvas);
}
function buildLensBlurFragmentSource(sampleCount: number): string {
  return `
    precision highp float;

    const int SAMPLES = ${sampleCount};
    const float GOLDEN_ANGLE = 2.39996323;
    const float PI = 3.14159265359;
    const float GAMMA = 2.2;
    const float GATHER_SOFT_PX = 3.0;
    // On-focal occlusion (Dr. Bokeh 근사): 초점 밖에서 카메라 쪽(깊이 큼) 샘플은 하드 컷 대신 소프트 감쇠
    const float ONFOCAL_OCCLUDE_EPS = 0.03;
    const float ONFOCAL_OCCLUDE_SOFT_RAMP = 0.05;
    const float WEIGHT_DIV_EPS = 1e-5;

    uniform sampler2D u_image;
    uniform sampler2D u_depthMap;
    uniform vec2 u_resolution;
    uniform float u_blurRadius;
    uniform float u_threshold;
    uniform vec2 u_focusRange;
    uniform int u_shape;

    varying vec2 v_texCoord;
    ${SUBJECT_BACKGROUND_GLSL}

    float focusDistance(float depth, vec2 uv, float subject) {
      float distance = max(max(u_focusRange.x - depth, depth - u_focusRange.y), 0.0);
      return max(distance, subjectBackground(depth, uv, subject, u_focusRange));
    }

    float blurDisk(float depth, vec2 uv, float subject) {
      float span = max(0.25, max(u_focusRange.x, 1.0 - u_focusRange.y));
      return sqrt(clamp(focusDistance(depth, uv, subject) / span, 0.0, 1.0)) * u_blurRadius;
    }

    float sdHexagon(vec2 p) {
      p = abs(p);
      return max(dot(p, normalize(vec2(1.7320508, 1.0))), p.y) - 1.0;
    }

    float sdHeart(vec2 p) {
      p.y -= 0.15;
      p *= 1.25;
      float a = p.x * p.x + p.y * p.y - 0.65;
      return a * a * a - p.x * p.x * p.y * p.y * p.y;
    }

    float sdStar(vec2 p) {
      float r = length(p);
      float a = atan(p.y, p.x);
      float n = 5.0;
      float sector = PI / n;
      float k = cos(floor(0.5 + a / sector) * sector - a);
      float boundary = mix(0.45, 1.0, smoothstep(0.15, 1.0, k));
      return r - boundary;
    }

    bool insideBokehShape(vec2 p, int shape) {
      if (shape == 1) { return sdHexagon(p) <= 0.0; }
      if (shape == 2) { return sdHeart(p)   <= 0.0; }
      if (shape == 3) { return sdStar(p)    <= 0.0; }
      return length(p) <= 1.0;
    }

    bool inFocusAt(vec2 uv) {
      vec2 p = clamp(uv, vec2(0.0), vec2(1.0));
      return focusDistance(texture2D(u_depthMap, p).r, p, subjectAt(p)) <= 0.0;
    }

    vec3 toLinear(vec3 srgb) {
      return pow(max(srgb, vec3(1e-6)), vec3(GAMMA));
    }

    vec3 toSrgb(vec3 lin) {
      return pow(max(lin, vec3(1e-6)), vec3(1.0 / GAMMA));
    }

    void main() {
      // 하이라이트는 가중치만 키움(색상 곱 부스트 없음 → 에너지 보존에 유리)
      const float BOKEH_INTENSITY = 8.0;

      float centerDepth = texture2D(u_depthMap, v_texCoord).r;
      vec3  centerSrgb  = texture2D(u_image,    v_texCoord).rgb;
      vec3  centerColor = toLinear(centerSrgb);
      float centerLuma  = dot(centerColor, vec3(0.299, 0.587, 0.114));

      float centerSubject = subjectAt(v_texCoord);
      float effectiveBlur = blurDisk(centerDepth, v_texCoord, centerSubject);
      if (effectiveBlur < 0.55) {
        gl_FragColor = vec4(centerSrgb, 1.0);
        return;
      }

      {
        vec2 texel = 1.0 / u_resolution;
        bool neighborInFocus =
          inFocusAt(v_texCoord + vec2(texel.x, 0.0)) ||
          inFocusAt(v_texCoord - vec2(texel.x, 0.0)) ||
          inFocusAt(v_texCoord + vec2(0.0, texel.y)) ||
          inFocusAt(v_texCoord - vec2(0.0, texel.y));
        if (neighborInFocus) {
          effectiveBlur *= 0.5;
        }
      }
      // Cat's eye: 종횡비 보정 NDC, 코너까지 정규화해 squash 계수가 음수로 가지 않게 clamp
      float asp = u_resolution.x / max(u_resolution.y, 1.0);
      vec2  ndc = vec2((v_texCoord.x - 0.5) * asp, v_texCoord.y - 0.5);
      float distFromCenter = length(ndc);
      float rmax = 0.5 * sqrt(asp * asp + 1.0);
      float distNorm = clamp(distFromCenter / max(rmax, 1e-4), 0.0, 1.0);
      vec2  dirToCenter = distFromCenter > 0.001 ? ndc / distFromCenter : vec2(1.0, 0.0);

      vec3  color       = vec3(0.0);
      float totalWeight = 0.0;
      float caOffset = effectiveBlur * 0.0008;
      float threshLin = pow(max(u_threshold, 1e-4), GAMMA);

      for (int i = 0; i < SAMPLES; i++) {
        float r     = sqrt(float(i) + 0.5) / sqrt(float(SAMPLES));
        float theta = float(i) * GOLDEN_ANGLE;
        vec2  shapePoint = vec2(cos(theta), sin(theta)) * r;

        float squash = mix(1.0, 0.55, distNorm * 0.95);
        float proj = dot(shapePoint, dirToCenter);
        vec2  perp = shapePoint - dirToCenter * proj;
        shapePoint = dirToCenter * proj + perp * squash;

        if (!insideBokehShape(shapePoint, u_shape)) { continue; }

        vec2 offset = shapePoint * (effectiveBlur / u_resolution);
        vec2 sampleCoord = clamp(v_texCoord + offset, vec2(0.0), vec2(1.0));
        vec2 offsetPx = offset * u_resolution;
        float distPx = length(offsetPx);

        vec2 caDir = normalize(offset + vec2(1e-6)) * caOffset;
        vec3 sR = texture2D(u_image, clamp(sampleCoord + caDir, vec2(0.0), vec2(1.0))).rgb;
        vec3 sG = texture2D(u_image, sampleCoord).rgb;
        vec3 sB = texture2D(u_image, clamp(sampleCoord - caDir, vec2(0.0), vec2(1.0))).rgb;
        vec3 sampleColor = toLinear(vec3(sR.r, sG.g, sB.b));
        float sampleDepth = texture2D(u_depthMap, sampleCoord).r;
        float sampleSubject = subjectAt(sampleCoord);
        float sampleDiskPx = max(0.75, blurDisk(sampleDepth, sampleCoord, sampleSubject));
        float gatherW = 1.0 - smoothstep(sampleDiskPx, sampleDiskPx + GATHER_SOFT_PX, distPx);

        float sampleLuma = dot(sampleColor, vec3(0.299, 0.587, 0.114));
        float lumaDiff   = abs(sampleLuma - centerLuma);

        float dd = sampleDepth - centerDepth;
        float edgeDepthW = exp(-(dd * dd) * (dd > 0.0 ? 3.0 : 10.0));

        // lumaDiff 계수를 5.0→3.0으로 낮춰 색상 경계에서의 이중 차단 완화 (Halo 감소)
        float edgeWeight = edgeDepthW * exp(-(lumaDiff * lumaDiff) * 3.0);
        float bokehWeight = 1.0;
        if (sampleLuma > threshLin) {
          float hiL = sampleLuma - threshLin;
          bokehWeight += hiL * hiL * BOKEH_INTENSITY;
        }
        float onFocalOcc = 1.0 - smoothstep(
          ONFOCAL_OCCLUDE_EPS,
          ONFOCAL_OCCLUDE_EPS + ONFOCAL_OCCLUDE_SOFT_RAMP,
          dd
        );
        // 피사체 색이 주변 배경 블러로 번지지 않게 한다.
        onFocalOcc *= 1.0 - smoothstep(0.1, 0.65, sampleSubject - centerSubject);
        float rim = smoothstep(0.52, 0.94, length(shapePoint));
        float shapeWeight = mix(0.7, 1.3, rim);
        float weight = bokehWeight * edgeWeight * gatherW * onFocalOcc * shapeWeight;

        color       += sampleColor * weight;
        totalWeight += weight;
      }

      float safeW = max(totalWeight, WEIGHT_DIV_EPS);
      vec3 blurredLinear = color / safeW;
      // 하한을 0.35→0.1로 낮춰 가중치가 적은 경계 픽셀도 블러가 섞이도록 함 (원본으로 스냅 억제)
      float blurMix = smoothstep(0.1, 8.0, totalWeight);
      vec3 mixedLinear = mix(centerColor, blurredLinear, blurMix);
      gl_FragColor = vec4(toSrgb(mixedLinear), 1.0);
    }
  `;
}

function renderLensBlurWebGL(
  sourceCanvas: HTMLCanvasElement,
  blurRadius: number,
  depthData: Uint8Array,
  depthWidth: number,
  depthHeight: number,
  bokehShape: number,
  focusRange: [number, number],
  subject: SubjectTextures | null,
  sampleCount: number
): HTMLCanvasElement {
  const maskCanvas = subject?.mask ?? null;
  const cacheKey = [
    sourceCanvas.width,
    sourceCanvas.height,
    blurRadius.toFixed(3),
    bokehShape,
    focusRange[0],
    focusRange[1],
    getCanvasCacheId(maskCanvas),
    sampleCount,
  ].join("|");
  let byParams = lensBlurCache.get(depthData);
  const cached = byParams?.get(cacheKey);
  if (cached) return cached;

  const W = sourceCanvas.width;
  const H = sourceCanvas.height;

  // SAMPLES는 GLSL 상수로 셰이더에 박히므로 샘플 수(96/40)별로 별도 프로그램을 캐시한다.
  const pass = getPass(
    `lensBlur:${sampleCount}`,
    buildLensBlurFragmentSource(sampleCount),
    {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    }
  );

  if (!pass) {
    throw new Error("WebGL is not available");
  }

  const { gl, canvas: glCanvas, program } = pass;
  resizeCanvas(glCanvas, W, H);
  gl.useProgram(program);
  gl.viewport(0, 0, W, H);
  bindQuadGeometry(pass);

  bindSourceTexture(pass, "image", 0, sourceCanvas);

  // Mask-Guided JBU: 저해상도 깊이 맵을 guide 이미지 해상도로 엣지 보존 업샘플 (캐시 활용)
  const depthCanvas = getOrComputeJBU(
    depthData,
    depthWidth,
    depthHeight,
    sourceCanvas,
    maskCanvas
  );
  bindSourceTexture(pass, "depth", 1, depthCanvas);

  const imageLocation = gl.getUniformLocation(program, "u_image");
  const depthLocation = gl.getUniformLocation(program, "u_depthMap");
  const resolutionLocation = gl.getUniformLocation(program, "u_resolution");
  const blurRadiusLocation = gl.getUniformLocation(program, "u_blurRadius");
  const thresholdLocation = gl.getUniformLocation(program, "u_threshold");
  const focusRangeLocation = gl.getUniformLocation(program, "u_focusRange");
  const shapeLocation = gl.getUniformLocation(program, "u_shape");

  gl.uniform1i(imageLocation, 0);
  gl.uniform1i(depthLocation, 1);
  bindSubjectTextures(pass, subject);
  gl.uniform2f(resolutionLocation, W, H);
  gl.uniform1f(blurRadiusLocation, blurRadius);
  gl.uniform1f(thresholdLocation, 0.6);
  const [dFar, dNear] = focusRangeUiToDepthBounds(focusRange);
  gl.uniform2f(focusRangeLocation, dFar, dNear);
  gl.uniform1i(shapeLocation, bokehShape);

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  const snapshot = snapshotWebGLCanvasTo2D(glCanvas);

  if (!byParams) {
    byParams = new Map();
    lensBlurCache.set(depthData, byParams);
  }
  byParams.set(cacheKey, snapshot);
  evictOldestIfNeeded(byParams, MAX_GPU_RESULT_CACHE_ENTRIES);

  return snapshot;
}

export function compositeBlur(
  outCanvas: HTMLCanvasElement,
  options: CompositeOptions
): void {
  const {
    image,
    depthData,
    depthWidth,
    depthHeight,
    blurRadius,
    bokehShape = 0,
    focusRange = [0, 100],
    blurInteractive = false,
    maxOutputEdge,
    focusFeather = 40,
    subjectMask = null,
  } = options;

  const { width: W, height: H } = getImageSize(image, maxOutputEdge);
  const longEdge = Math.max(image.naturalWidth, image.naturalHeight);
  const actualBlur = (blurRadius / BLUR_SLIDER_MAX) * (longEdge * 0.012);

  resizeCanvas(outCanvas, W, H);
  const ctx = outCanvas.getContext("2d")!;

  const maxEdge = blurInteractive ? INTERACTIVE_BLUR_MAX_EDGE : MAX_WEBGL_INPUT_EDGE;
  const lensBlurSamples = blurInteractive
    ? INTERACTIVE_LENS_BLUR_SAMPLES
    : FINAL_LENS_BLUR_SAMPLES;
  const { canvas: downscaledCanvas, scale } = createDownscaledCanvas(image, maxEdge);
  const scaledBlurRadius = actualBlur * scale;
  const edgeZone = focusFeatherToEdgeZone(focusFeather);

  ctx.clearRect(0, 0, W, H);
  // 저장 경로에서는 원본 해상도의 선명 영역을 보존한다.
  ctx.drawImage(image, 0, 0, W, H);

  if (scaledBlurRadius <= 0) {
    return;
  }

  // Mask-Guided JBU용 마스크 캔버스: subjectMask가 있으면 softData로 생성
  const jbuMaskCanvas = subjectMask
    ? buildMaskTextureCanvas(subjectMask, downscaledCanvas.width, downscaledCanvas.height)
    : null;
  const subjectTextures =
    subjectMask && jbuMaskCanvas
      ? { mask: jbuMaskCanvas, near: buildSubjectNearCanvas(subjectMask) }
      : null;

  let lensBlurCanvas: HTMLCanvasElement;
  try {
    lensBlurCanvas = renderLensBlurWebGL(
      downscaledCanvas,
      scaledBlurRadius,
      depthData,
      depthWidth,
      depthHeight,
      bokehShape,
      focusRange,
      subjectTextures,
      lensBlurSamples
    );
  } catch {
    lensBlurCanvas = makeCanvas(downscaledCanvas.width, downscaledCanvas.height);
    const fallback = lensBlurCanvas.getContext("2d")!;
    fallback.filter = `blur(${scaledBlurRadius * 0.5}px)`;
    fallback.drawImage(downscaledCanvas, 0, 0);
    fallback.filter = "none";
  }

  const blurLayer = makeCanvas(W, H);
  const blurCtx = blurLayer.getContext("2d")!;
  blurCtx.imageSmoothingEnabled = true;
  blurCtx.imageSmoothingQuality = "high";
  blurCtx.drawImage(lensBlurCanvas, 0, 0, W, H);
  applyFilmGrainToBlurLayer(blurCtx, W, H, blurInteractive);

  const blurMask = renderBlurAlphaMaskWebGL(
    getOrComputeJBU(depthData, depthWidth, depthHeight, downscaledCanvas, jbuMaskCanvas),
    focusRange,
    edgeZone,
    subjectTextures
  );
  blurCtx.globalCompositeOperation = "destination-in";
  blurCtx.drawImage(blurMask, 0, 0, W, H);
  if (subjectMask) {
    // 피사체 영역은 원본으로 남긴다. 경계 부드러움은 피사체 경계를 얼마나 풀지 정한다.
    const featherPx =
      (Math.max(0, Math.min(100, focusFeather)) / 100) * Math.max(W, H) * 0.0035;
    blurCtx.globalCompositeOperation = "destination-out";
    blurCtx.drawImage(buildSubjectLockCanvas(subjectMask, W, H, featherPx), 0, 0, W, H);
  }
  blurCtx.globalCompositeOperation = "source-over";

  ctx.drawImage(blurLayer, 0, 0);
}

/**
 * SubjectMask.softData(0–255)를 그레이스케일 캔버스로 변환한다.
 * CSS blur 없이 순수 픽셀값을 사용 — BFS box blur로 이미 부드럽게 처리됨.
 * JBU 셰이더의 u_mask(TEXTURE2)로 전달되어 경계 분리 가중치를 제공한다.
 */
function buildMaskTextureCanvas(
  mask: SubjectMask,
  targetW: number,
  targetH: number
): HTMLCanvasElement {
  return getCachedMaskCanvas(maskTextureCanvasCache, mask, targetW, targetH, () => {
    const raw = makeCanvas(mask.width, mask.height);
    const rawCtx = raw.getContext("2d")!;
    const imageData = rawCtx.createImageData(mask.width, mask.height);

    for (let i = 0; i < mask.width * mask.height; i++) {
      const val = mask.softData[i] ?? 0;
      const base = i * 4;
      imageData.data[base] = val;
      imageData.data[base + 1] = val;
      imageData.data[base + 2] = val;
      imageData.data[base + 3] = 255;
    }
    rawCtx.putImageData(imageData, 0, 0);

    const scaled = makeCanvas(targetW, targetH);
    const scaledCtx = scaled.getContext("2d")!;
    scaledCtx.imageSmoothingEnabled = true;
    scaledCtx.imageSmoothingQuality = "high";
    scaledCtx.drawImage(raw, 0, 0, targetW, targetH);
    return scaled;
  });
}

function buildSubjectLockCanvas(
  mask: SubjectMask,
  targetW: number,
  targetH: number,
  featherPx = 0
): HTMLCanvasElement {
  const feather = Math.round(featherPx * 2) / 2;
  return getCachedMaskCanvas(subjectLockCanvasCache, mask, targetW, targetH, () => {
    const raw = makeCanvas(mask.width, mask.height);
    const rawCtx = raw.getContext("2d")!;
    const imageData = rawCtx.createImageData(mask.width, mask.height);

    for (let i = 0; i < mask.width * mask.height; i++) {
      const base = i * 4;
      imageData.data[base] = 255;
      imageData.data[base + 1] = 255;
      imageData.data[base + 2] = 255;
      imageData.data[base + 3] = mask.softData[i];
    }
    rawCtx.putImageData(imageData, 0, 0);

    const scaled = makeCanvas(targetW, targetH);
    const scaledCtx = scaled.getContext("2d")!;
    scaledCtx.imageSmoothingEnabled = true;
    scaledCtx.imageSmoothingQuality = "high";
    if (feather >= 0.5) scaledCtx.filter = `blur(${feather}px)`;
    scaledCtx.drawImage(raw, 0, 0, targetW, targetH);
    scaledCtx.filter = "none";
    return scaled;
  }, `@${feather}`);
}
