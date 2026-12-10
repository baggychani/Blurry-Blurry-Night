export interface InferenceMap {
  data: Uint8Array;
  width: number;
  height: number;
}

export interface ImageInferenceResult extends InferenceMap {
  subject?: InferenceMap;
}

/** Coordinates are ratios (0–1) of the photo's width and height. */
export type SegmentPrompt =
  | {
      kind: "box";
      xMin: number;
      yMin: number;
      xMax: number;
      yMax: number;
      /** A point that is likely on the object; the box center when omitted. */
      anchor?: { xRatio: number; yRatio: number };
    }
  | { kind: "point"; xRatio: number; yRatio: number };

export interface ImageInferenceRequest {
  id: number;
  imageDataUrl: string;
  /** Same value for the same photo, so the worker can reuse its image analysis. */
  imageKey?: number;
  /** Find the object the user pointed at instead of estimating depth. */
  prompt?: SegmentPrompt;
}

export type ImageInferenceResponse =
  | { type: "progress"; id: number; progress: number }
  | { type: "estimating"; id: number }
  | ({ type: "result"; id: number } & ImageInferenceResult)
  | { type: "error"; id: number; error: string };
