export interface InferenceMap {
  data: Uint8Array;
  width: number;
  height: number;
}

export interface ImageInferenceResult extends InferenceMap {
  subject?: InferenceMap;
}

export interface ImageInferenceRequest {
  id: number;
  imageDataUrl: string;
}

export type ImageInferenceResponse =
  | { type: "progress"; id: number; progress: number }
  | { type: "estimating"; id: number }
  | ({ type: "result"; id: number } & ImageInferenceResult)
  | { type: "error"; id: number; error: string };
