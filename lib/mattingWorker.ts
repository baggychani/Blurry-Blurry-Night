/// <reference lib="webworker" />

import "./depthWorkerInit";
import { env, pipeline } from "@huggingface/transformers";
import type {
  ImageInferenceRequest,
  ImageInferenceResponse,
} from "./imageInferenceProtocol";

env.allowLocalModels = false;
env.useBrowserCache = true;

const MATTE_MODEL_ID = "onnx-community/BiRefNet_lite-ONNX";

type SegmentationResult = Array<{
  mask: {
    data: Uint8ClampedArray | Uint8Array;
    width: number;
    height: number;
  };
}>;

let segmenterPromise: Promise<unknown> | null = null;

function post(response: ImageInferenceResponse, transfer?: Transferable[]) {
  self.postMessage(response, { transfer });
}

function getSegmenter(id: number) {
  segmenterPromise ??= pipeline("image-segmentation", MATTE_MODEL_ID, {
    device: "webgpu",
    dtype: "fp16",
    progress_callback: (event) => {
      if (event.status === "progress" && event.file.endsWith(".onnx")) {
        post({ type: "progress", id, progress: event.progress });
      }
    },
  });
  return segmenterPromise;
}

self.onmessage = async (event: MessageEvent<ImageInferenceRequest>) => {
  const { id, imageDataUrl } = event.data;
  try {
    const segmenter = await getSegmenter(id);
    post({ type: "estimating", id });
    const result = (await (segmenter as (input: string) => Promise<unknown>)(
      imageDataUrl
    )) as SegmentationResult;

    const mask = result[0]?.mask;
    if (!mask) throw new Error("매팅 결과에 마스크가 없습니다");

    const data = new Uint8Array(mask.data);
    post({ type: "result", id, data, width: mask.width, height: mask.height }, [
      data.buffer,
    ]);
  } catch (error) {
    post({
      type: "error",
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
