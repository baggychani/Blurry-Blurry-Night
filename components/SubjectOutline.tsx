import { useEffect, useRef } from "react";
import type { SubjectMask } from "@/lib/webglComposite";

export default function SubjectOutline({ mask }: { mask: SubjectMask }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const { width, height, data, softData } = mask;
    const overlay = ctx.createImageData(width, height);
    const radius = Math.max(1, Math.round(Math.max(width, height) / 360));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (!data[i]) continue;
        const isEdge =
          x < radius ||
          x >= width - radius ||
          y < radius ||
          y >= height - radius ||
          !data[i - radius] ||
          !data[i + radius] ||
          !data[i - radius * width] ||
          !data[i + radius * width];
        const index = i * 4;
        overlay.data[index] = 247;
        overlay.data[index + 1] = 205;
        overlay.data[index + 2] = 135;
        overlay.data[index + 3] = isEdge ? 240 : Math.round(softData[i] * 0.14);
      }
    }
    ctx.putImageData(overlay, 0, 0);
  }, [mask]);

  return (
    <canvas
      ref={canvasRef}
      width={mask.width}
      height={mask.height}
      role="img"
      aria-label="선택된 피사체 영역"
      className="pointer-events-none absolute inset-0 z-[1] h-full w-full"
    />
  );
}
