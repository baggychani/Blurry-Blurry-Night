import {
  AutoProcessor,
  RawImage,
  SamModel,
  type Tensor,
} from "@huggingface/transformers";
import { refineMatte } from "./guidedFilter";
import type { InferenceMap, SegmentPrompt } from "./imageInferenceProtocol";

/** Box/point-prompted segmentation (SlimSAM, about 14 MB quantized). */
const SAM_MODEL_ID = "Xenova/slimsam-77-uniform";
/** Masks scoring within this much of the best are treated as equally likely. */
const POINT_SCORE_TOLERANCE = 0.04;
const BOX_SCORE_TOLERANCE = 0.02;
/** SAM point labels for a box's top-left and bottom-right corners. */
const BOX_TOP_LEFT = 2;
const BOX_BOTTOM_RIGHT = 3;
const MAX_POINT_AREA_RATIO = 0.6;

type HeightWidth = [number, number];
type SamInputs = {
  pixel_values: Tensor;
  original_sizes: HeightWidth[];
  reshaped_input_sizes: HeightWidth[];
};
type SamProcessorLike = {
  (image: RawImage): Promise<SamInputs>;
  reshape_input_points(
    points: number[][][],
    originalSizes: HeightWidth[],
    reshapedSizes: HeightWidth[],
    isBoundingBox?: boolean
  ): Tensor;
  image_processor: { add_input_labels(labels: number[][], points: Tensor): Tensor };
  post_process_masks(
    masks: Tensor,
    originalSizes: HeightWidth[],
    reshapedSizes: HeightWidth[],
    options: { binarize: boolean }
  ): Promise<Tensor[]>;
};
type SamModelLike = {
  get_image_embeddings(inputs: SamInputs): Promise<Record<string, Tensor>>;
  (inputs: Record<string, Tensor>): Promise<{ pred_masks: Tensor; iou_scores: Tensor }>;
};

let modelPromise: Promise<SamModelLike> | null = null;
let processorPromise: Promise<SamProcessorLike> | null = null;
let cachedImage: {
  key: number;
  inputs: SamInputs;
  embeddings: Record<string, Tensor>;
} | null = null;

function loadModel(onProgress: (progress: number) => void) {
  const files = new Map<string, { loaded: number; total: number }>();
  return SamModel.from_pretrained(SAM_MODEL_ID, {
    device: "wasm",
    dtype: "q8",
    progress_callback: (event) => {
      if (event.status !== "progress" || !event.file.endsWith(".onnx")) return;
      files.set(event.file, { loaded: event.loaded, total: event.total });
      let loaded = 0;
      let total = 0;
      files.forEach((file) => {
        loaded += file.loaded;
        total += file.total;
      });
      if (total > 0) onProgress((loaded / total) * 100);
    },
  }) as unknown as Promise<SamModelLike>;
}

function pickMask(
  logits: Float32Array,
  scores: Float32Array,
  pixelCount: number,
  prompt: SegmentPrompt
): number {
  const count = scores.length;
  let best = 0;
  for (let i = 1; i < count; i++) if (scores[i] > scores[best]) best = i;

  // Among near-equal candidates prefer the larger one: a tap on a shirt should pick
  // the whole person, and a box around a person should not lose their legs.
  const tolerance = prompt.kind === "box" ? BOX_SCORE_TOLERANCE : POINT_SCORE_TOLERANCE;
  let pick = best;
  let pickArea = -1;
  for (let i = 0; i < count; i++) {
    if (scores[i] < scores[best] - tolerance) continue;
    let area = 0;
    const offset = i * pixelCount;
    for (let p = 0; p < pixelCount; p++) if (logits[offset + p] > 0) area++;
    if (area > pixelCount * MAX_POINT_AREA_RATIO) continue;
    if (area > pickArea) {
      pick = i;
      pickArea = area;
    }
  }
  return pick;
}

export async function segmentWithPrompt(
  image: RawImage,
  imageKey: number,
  prompt: SegmentPrompt,
  onProgress: (progress: number) => void
): Promise<InferenceMap | null> {
  modelPromise ??= loadModel(onProgress).catch((error) => {
    modelPromise = null;
    throw error;
  });
  processorPromise ??= (
    AutoProcessor.from_pretrained(SAM_MODEL_ID) as unknown as Promise<SamProcessorLike>
  ).catch((error) => {
    processorPromise = null;
    throw error;
  });
  const [model, processor] = await Promise.all([modelPromise, processorPromise]);

  if (cachedImage?.key !== imageKey) {
    cachedImage = null;
    const inputs = await processor(image);
    cachedImage = {
      key: imageKey,
      inputs,
      embeddings: await model.get_image_embeddings(inputs),
    };
  }
  const { inputs, embeddings } = cachedImage;
  const { width: W, height: H } = image;
  const sizes = [inputs.original_sizes, inputs.reshaped_input_sizes] as const;

  // This decoder takes no box input. A box is given as its two corner points
  // (labels 2 and 3) plus one point on the object, which separates touching people.
  const coords: number[][] = [];
  const labels: number[] = [];
  if (prompt.kind === "box") {
    const anchor = prompt.anchor ?? {
      xRatio: (prompt.xMin + prompt.xMax) / 2,
      yRatio: (prompt.yMin + prompt.yMax) / 2,
    };
    coords.push(
      [prompt.xMin * W, prompt.yMin * H],
      [prompt.xMax * W, prompt.yMax * H],
      [anchor.xRatio * W, anchor.yRatio * H]
    );
    labels.push(BOX_TOP_LEFT, BOX_BOTTOM_RIGHT, 1);
  } else {
    coords.push([prompt.xRatio * W, prompt.yRatio * H]);
    labels.push(1);
  }
  const points = processor.reshape_input_points([coords], ...sizes);
  const outputs = await model({
    ...embeddings,
    input_points: points,
    input_labels: processor.image_processor.add_input_labels([labels], points),
  });
  const [masks] = await processor.post_process_masks(outputs.pred_masks, ...sizes, {
    binarize: false,
  });
  const logits = masks.data as Float32Array;
  const pixelCount = W * H;
  const choice = pickMask(logits, outputs.iou_scores.data as Float32Array, pixelCount, prompt);

  const alpha = new Float32Array(pixelCount);
  let covered = 0;
  const offset = choice * pixelCount;
  // Use SAM's own decision (logit > 0). Its uncertain areas, such as a neighbour in a
  // similar shirt, would otherwise be pulled into the mask by the edge refinement.
  for (let i = 0; i < pixelCount; i++) {
    if (logits[offset + i] <= 0) continue;
    alpha[i] = 1;
    covered++;
  }
  if (covered < pixelCount * 0.0005) return null;

  const guide = image.rgb();
  return {
    data: refineMatte(
      { data: guide.data, width: guide.width, height: guide.height, channels: 3 },
      { data: alpha, width: W, height: H, scale: 1 },
      { radius: 4, eps: 2e-4, contrast: 1.6 }
    ),
    width: W,
    height: H,
  };
}
