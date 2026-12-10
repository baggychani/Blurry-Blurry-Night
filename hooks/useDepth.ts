"use client";

import { useCallback } from "react";
import type { SegmentPrompt } from "@/lib/imageInferenceProtocol";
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
  /** Finds the object inside a box or under a tap. Resolves to an empty map when none is found. */
  const findSubject = useCallback(
    (
      image: HTMLImageElement,
      prompt: SegmentPrompt,
      imageKey: number,
      onProgress?: (progress: number) => void
    ) => estimate(image, { prompt, imageKey, onProgress }),
    [estimate]
  );
  return { cancelDepth: cancel, estimateDepth: estimate, findSubject, progress, status };
}
