"use client";

import { useImageInference, type ImageInferenceStatus } from "./useImageInference";

export type DepthStatus = ImageInferenceStatus;

function createDepthWorker() {
  return new Worker(new URL("../lib/depthWorker.ts", import.meta.url), {
    type: "module",
  });
}

export function useDepth() {
  const { cancel, estimate, progress, status } = useImageInference(
    createDepthWorker,
    1024
  );
  return { cancelDepth: cancel, estimateDepth: estimate, progress, status };
}
