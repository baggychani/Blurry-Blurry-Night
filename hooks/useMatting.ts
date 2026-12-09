"use client";

import { useEffect, useState } from "react";
import { getDeviceTier } from "@/lib/deviceTier";
import { useImageInference } from "./useImageInference";

function createMattingWorker() {
  return new Worker(new URL("../lib/mattingWorker.ts", import.meta.url), {
    type: "module",
  });
}

export function useMatting() {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    setAvailable(getDeviceTier() === "desktop" && "gpu" in navigator);
  }, []);

  const { cancel, estimate, progress, status } = useImageInference(
    createMattingWorker,
    1024
  );
  return { available, cancelMatte: cancel, estimateMatte: estimate, progress, status };
}
