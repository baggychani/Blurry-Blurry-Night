"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { imageToDataUrl } from "@/lib/imageToDataUrl";
import type {
  ImageInferenceRequest,
  ImageInferenceResponse,
  ImageInferenceResult,
  SegmentPrompt,
} from "@/lib/imageInferenceProtocol";

export type InferenceOptions = {
  prompt?: SegmentPrompt;
  imageKey?: number;
  onProgress?: (progress: number) => void;
};

export type ImageInferenceStatus =
  | "idle"
  | "loading_model"
  | "estimating"
  | "ready"
  | "error";

// Continue a slow download while it is reporting progress. Recover if the worker goes silent.
const WORKER_INACTIVITY_MS = 120_000;

type PendingRequest = {
  resolve: (result: ImageInferenceResult) => void;
  reject: (error: Error) => void;
  timer: number;
};

export function useImageInference(createWorker: () => Worker, maxInputEdge: number) {
  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef<PendingRequest | null>(null);
  const requestIdRef = useRef(0);
  const [status, setStatus] = useState<ImageInferenceStatus>("idle");
  const [progress, setProgress] = useState(0);

  const stopWorker = useCallback((error: Error) => {
    workerRef.current?.terminate();
    workerRef.current = null;
    const pending = pendingRef.current;
    if (pending) {
      pendingRef.current = null;
      window.clearTimeout(pending.timer);
      pending.reject(error);
    }
  }, []);

  useEffect(() => () => stopWorker(new Error("Image worker closed")), [stopWorker]);

  const cancel = useCallback(() => {
    if (pendingRef.current) stopWorker(new Error("Photo changed"));
    setStatus(workerRef.current ? "ready" : "idle");
    setProgress(0);
  }, [stopWorker]);

  const estimate = useCallback(
    async (
      image: HTMLImageElement,
      options: InferenceOptions = {}
    ): Promise<ImageInferenceResult> => {
      if (pendingRef.current) throw new Error("Image worker is busy");
      const { prompt, imageKey, onProgress } = options;
      // 피사체 찾기는 이미 끝난 사진 분석 상태를 건드리지 않는다.
      const tracksStatus = !prompt;

      const fail = (error: Error) => {
        stopWorker(error);
        if (!tracksStatus) return;
        setProgress(0);
        setStatus("error");
      };

      let imageDataUrl: string;
      let worker: Worker;
      try {
        imageDataUrl = imageToDataUrl(image, maxInputEdge);
        const existingWorker = workerRef.current;
        worker = existingWorker ?? createWorker();
        workerRef.current = worker;
        if (tracksStatus) {
          setStatus(existingWorker ? "estimating" : "loading_model");
          setProgress(existingWorker ? 100 : 0);
        }
      } catch (error) {
        const reason = error instanceof Error ? error : new Error(String(error));
        fail(reason);
        throw reason;
      }

      const id = requestIdRef.current++;
      const timeout = () =>
        window.setTimeout(
          () => fail(new Error("Image worker stopped responding")),
          WORKER_INACTIVITY_MS
        );

      return new Promise<ImageInferenceResult>((resolve, reject) => {
        pendingRef.current = { resolve, reject, timer: timeout() };
        worker.onmessage = (event: MessageEvent<ImageInferenceResponse>) => {
          const message = event.data;
          const pending = pendingRef.current;
          if (workerRef.current !== worker || !pending || message.id !== id) return;

          window.clearTimeout(pending.timer);
          switch (message.type) {
            case "progress": {
              const value = Math.max(0, Math.min(100, Math.round(message.progress)));
              if (tracksStatus) setProgress(value);
              onProgress?.(value);
              pending.timer = timeout();
              break;
            }
            case "estimating":
              if (tracksStatus) {
                setStatus("estimating");
                setProgress(100);
              }
              pending.timer = timeout();
              break;
            case "result":
              pendingRef.current = null;
              if (tracksStatus) setStatus("ready");
              pending.resolve({
                data: message.data,
                width: message.width,
                height: message.height,
                subject: message.subject,
              });
              break;
            case "error":
              fail(new Error(message.error));
              break;
          }
        };
        worker.onerror = (event) => {
          if (workerRef.current === worker) {
            fail(new Error(event.message || "Image worker failed"));
          }
        };
        worker.onmessageerror = () => {
          if (workerRef.current === worker)
            fail(new Error("Invalid reply from image worker"));
        };

        try {
          const request: ImageInferenceRequest = { id, imageDataUrl, imageKey, prompt };
          worker.postMessage(request);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    [createWorker, maxInputEdge, stopWorker]
  );

  return { cancel, estimate, progress, status };
}
