/// <reference lib="webworker" />

import "./depthWorkerInit";
import { env, pipeline, RawImage } from "@huggingface/transformers";
import { estimateInitialSubject } from "./initialSubjectWorkerModel";
import { segmentWithPrompt } from "./promptSegmenter";
import type {
  ImageInferenceRequest,
  ImageInferenceResponse,
} from "./imageInferenceProtocol";

env.allowLocalModels = false;
env.useBrowserCache = true;

const DEPTH_MODEL_ID = "onnx-community/depth-anything-v2-small";

type RawDepthImage = {
  data: Uint8Array | Uint8ClampedArray | Float32Array;
  width: number;
  height: number;
};

let estimatorPromise: Promise<unknown> | null = null;

function post(response: ImageInferenceResponse, transfer?: Transferable[]) {
  self.postMessage(response, { transfer });
}

function getEstimator(id: number) {
  estimatorPromise ??= pipeline("depth-estimation", DEPTH_MODEL_ID, {
    device: "wasm",
    dtype: "q8",
    progress_callback: (event) => {
      if (event.status === "progress" && event.file.endsWith(".onnx")) {
        post({ type: "progress", id, progress: event.progress });
      }
    },
  });
  return estimatorPromise;
}

function isRawDepthImage(value: unknown): value is RawDepthImage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    "data" in candidate &&
    "width" in candidate &&
    "height" in candidate &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number"
  );
}

function extractDepthImage(result: unknown): RawDepthImage {
  if (typeof result !== "object" || result === null) {
    throw new Error("Depth result is empty");
  }

  const record = result as Record<string, unknown>;
  const prediction = record.predicted_depth as
    | { data?: unknown; dims?: number[] }
    | undefined;
  const predictionHeight = prediction?.dims?.at(-2);
  const predictionWidth = prediction?.dims?.at(-1);
  if (
    prediction?.data instanceof Float32Array &&
    predictionWidth &&
    predictionHeight &&
    prediction.data.length === predictionWidth * predictionHeight
  ) {
    return { data: prediction.data, width: predictionWidth, height: predictionHeight };
  }
  const depth = record.depth;

  if (!isRawDepthImage(depth)) {
    throw new Error("Depth result does not contain an image-like depth map");
  }

  return depth;
}

function stretchUint8Depth(values: Uint8Array): Uint8Array {
  const pixelCount = values.length;
  const hist = new Uint32Array(256);
  for (let i = 0; i < pixelCount; i++) hist[values[i]]++;

  const lowTarget = Math.max(0, Math.floor(pixelCount * 0.01));
  const highTarget = Math.max(0, Math.floor(pixelCount * 0.99));
  let cumulative = 0;
  let low = 0;
  let high = 255;

  for (let i = 0; i < 256; i++) {
    cumulative += hist[i];
    if (cumulative >= lowTarget) {
      low = i;
      break;
    }
  }

  cumulative = 0;
  for (let i = 0; i < 256; i++) {
    cumulative += hist[i];
    if (cumulative >= highTarget) {
      high = i;
      break;
    }
  }

  if (high - low < 8) return values;

  const output = new Uint8Array(pixelCount);
  const range = high - low;
  for (let i = 0; i < pixelCount; i++) {
    output[i] = Math.max(0, Math.min(255, Math.round(((values[i] - low) / range) * 255)));
  }
  return output;
}

function stretchFloatDepth(source: Float32Array, pixelCount: number): Uint8Array {
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < pixelCount; i++) {
    const value = source[i];
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }

  if (!Number.isFinite(min) || !Number.isFinite(max) || max - min < 1e-6) {
    return new Uint8Array(pixelCount);
  }

  const bins = 1024;
  const hist = new Uint32Array(bins);
  const rawRange = max - min;
  for (let i = 0; i < pixelCount; i++) {
    const value = source[i];
    if (!Number.isFinite(value)) continue;
    const bin = Math.max(
      0,
      Math.min(bins - 1, Math.floor(((value - min) / rawRange) * (bins - 1)))
    );
    hist[bin]++;
  }

  const lowTarget = Math.max(0, Math.floor(pixelCount * 0.01));
  const highTarget = Math.max(0, Math.floor(pixelCount * 0.99));
  let cumulative = 0;
  let lowBin = 0;
  let highBin = bins - 1;

  for (let i = 0; i < bins; i++) {
    cumulative += hist[i];
    if (cumulative >= lowTarget) {
      lowBin = i;
      break;
    }
  }

  cumulative = 0;
  for (let i = 0; i < bins; i++) {
    cumulative += hist[i];
    if (cumulative >= highTarget) {
      highBin = i;
      break;
    }
  }

  const low = min + (lowBin / (bins - 1)) * rawRange;
  const high = min + (highBin / (bins - 1)) * rawRange;
  const range = Math.max(1e-6, high - low);
  const output = new Uint8Array(pixelCount);

  for (let i = 0; i < pixelCount; i++) {
    const value = Number.isFinite(source[i]) ? source[i] : low;
    output[i] = Math.max(0, Math.min(255, Math.round(((value - low) / range) * 255)));
  }

  return output;
}

function normalizeDepth(depth: RawDepthImage): Uint8Array {
  const source = depth.data;
  const pixelCount = depth.width * depth.height;

  if (source instanceof Uint8Array || source instanceof Uint8ClampedArray) {
    const gray = new Uint8Array(pixelCount);

    if (source.length === pixelCount) {
      gray.set(source);
      return stretchUint8Depth(gray);
    }

    if (source.length >= pixelCount * 4) {
      for (let i = 0; i < pixelCount; i++) {
        gray[i] = source[i * 4];
      }
      return stretchUint8Depth(gray);
    }

    gray.set(source.slice(0, pixelCount));
    return stretchUint8Depth(gray);
  }

  return stretchFloatDepth(source, pixelCount);
}

async function findPromptedSubject(request: ImageInferenceRequest) {
  const { id, imageDataUrl, imageKey = -1, prompt } = request;
  if (!prompt) return;
  const image = await RawImage.read(imageDataUrl);
  const matte = await segmentWithPrompt(image, imageKey, prompt, (progress) =>
    post({ type: "progress", id, progress })
  );
  if (matte) {
    post({ type: "result", id, ...matte }, [matte.data.buffer]);
  } else {
    post({ type: "result", id, data: new Uint8Array(0), width: 0, height: 0 });
  }
}

self.onmessage = async (event: MessageEvent<ImageInferenceRequest>) => {
  const { id, imageDataUrl } = event.data;
  try {
    if (event.data.prompt) {
      await findPromptedSubject(event.data);
      return;
    }
    const estimator = await getEstimator(id);
    post({ type: "estimating", id });
    const image = await RawImage.read(imageDataUrl);
    const result = await (estimator as (input: RawImage) => Promise<unknown>)(image);
    const depth = extractDepthImage(result);
    const data = normalizeDepth(depth);

    const subject = await estimateInitialSubject(image);
    const reply = {
      type: "result" as const,
      id,
      data,
      width: depth.width,
      height: depth.height,
    };
    if (subject) {
      post({ ...reply, subject }, [data.buffer, subject.data.buffer]);
    } else {
      post(reply, [data.buffer]);
    }
  } catch (error) {
    post({
      type: "error",
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
