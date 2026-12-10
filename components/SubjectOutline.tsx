import { useEffect, useRef, useState } from "react";
import type { SubjectMask } from "@/lib/webglComposite";

const ISO = 128;
const OUTLINE_COLOR = "rgb(247, 205, 135)";
const TINT_ALPHA = 0.12;

/**
 * Trace the mask edge with sub-pixel accuracy (marching squares on the soft mask),
 * so the outline is a smooth line at screen resolution instead of enlarged mask pixels.
 */
function traceOutline(mask: SubjectMask, scaleX: number, scaleY: number): Path2D {
  const { width, height, softData } = mask;
  const path = new Path2D();
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (softData[y * width + x] < ISO) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) return path;

  const point = (x: number, y: number): [number, number] => [
    (x + 0.5) * scaleX,
    (y + 0.5) * scaleY,
  ];
  const segment = (a: [number, number], b: [number, number]) => {
    path.moveTo(a[0], a[1]);
    path.lineTo(b[0], b[1]);
  };
  const lerp = (from: number, to: number) => (to === from ? 0.5 : (ISO - from) / (to - from));

  for (let y = Math.max(0, top - 1); y < Math.min(height - 1, bottom + 1); y++) {
    for (let x = Math.max(0, left - 1); x < Math.min(width - 1, right + 1); x++) {
      const tl = softData[y * width + x];
      const tr = softData[y * width + x + 1];
      const br = softData[(y + 1) * width + x + 1];
      const bl = softData[(y + 1) * width + x];
      const index =
        (tl >= ISO ? 8 : 0) | (tr >= ISO ? 4 : 0) | (br >= ISO ? 2 : 0) | (bl >= ISO ? 1 : 0);
      if (index === 0 || index === 15) continue;

      const topEdge = point(x + lerp(tl, tr), y);
      const rightEdge = point(x + 1, y + lerp(tr, br));
      const bottomEdge = point(x + lerp(bl, br), y + 1);
      const leftEdge = point(x, y + lerp(tl, bl));
      switch (index) {
        case 1:
        case 14:
          segment(leftEdge, bottomEdge);
          break;
        case 2:
        case 13:
          segment(bottomEdge, rightEdge);
          break;
        case 3:
        case 12:
          segment(leftEdge, rightEdge);
          break;
        case 4:
        case 11:
          segment(topEdge, rightEdge);
          break;
        case 6:
        case 9:
          segment(topEdge, bottomEdge);
          break;
        case 7:
        case 8:
          segment(leftEdge, topEdge);
          break;
        case 5:
          segment(leftEdge, topEdge);
          segment(bottomEdge, rightEdge);
          break;
        case 10:
          segment(topEdge, rightEdge);
          segment(leftEdge, bottomEdge);
          break;
      }
    }
  }
  return path;
}

function buildTint(mask: SubjectMask): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = mask.width;
  canvas.height = mask.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;
  const image = ctx.createImageData(mask.width, mask.height);
  for (let i = 0; i < mask.softData.length; i++) {
    image.data[i * 4] = 247;
    image.data[i * 4 + 1] = 205;
    image.data[i * 4 + 2] = 135;
    image.data[i * 4 + 3] = Math.round(mask.softData[i] * TINT_ALPHA);
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

export default function SubjectOutline({ mask }: { mask: SubjectMask }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      setSize((current) =>
        current?.width === width && current.height === height ? current : { width, height }
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !size) return;
    canvas.width = size.width;
    canvas.height = size.height;
    ctx.clearRect(0, 0, size.width, size.height);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(buildTint(mask), 0, 0, size.width, size.height);

    const dpr = window.devicePixelRatio || 1;
    const outline = traceOutline(mask, size.width / mask.width, size.height / mask.height);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(0, 0, 0, 0.35)";
    ctx.lineWidth = 3.5 * dpr;
    ctx.stroke(outline);
    ctx.strokeStyle = OUTLINE_COLOR;
    ctx.lineWidth = 1.6 * dpr;
    ctx.stroke(outline);
  }, [mask, size]);

  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label="선택된 피사체 영역"
      className="pointer-events-none absolute inset-0 z-[1] h-full w-full"
    />
  );
}
