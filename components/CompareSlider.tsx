"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getImageSize, PREVIEW_MAX_EDGE, resizeCanvas } from "@/lib/previewSize";
import type { SubjectMask } from "@/lib/webglComposite";
import SubjectOutline from "./SubjectOutline";

interface CompareSliderProps {
  originalImage: HTMLImageElement;
  resultCanvas: HTMLCanvasElement;
  /** 새 픽셀이 그려졌을 때만 비교 화면을 갱신한다. */
  resultVersion: number;
  /** true일 때만 사진 탭이 초점 변경으로 처리됨 (슬라이더 분리와 겹치지 않음) */
  tapFocusMode: boolean;
  compareMode: boolean;
  subjectOutline: SubjectMask | null;
  focusPoint?: RatioPoint | null;
  /** 이미지 표시 영역 안에서의 탭 좌표(0~1) */
  onTapFocus?: (point: { xRatio: number; yRatio: number }) => void;
  /** 짧은 탭이 아니라 드래그로 영역을 지정했을 때 (0~1 비율 박스) */
  onBoxFocus?: (box: RatioBox) => void;
}

type RatioPoint = { xRatio: number; yRatio: number };
type RatioBox = { xMin: number; yMin: number; xMax: number; yMax: number };
type ImageFrame = { left: number; top: number; width: number; height: number };

const TAP_MOVE_THRESHOLD_PX = 12;

function getContainedImageFrame(
  containerWidth: number,
  containerHeight: number,
  imageWidth: number,
  imageHeight: number
): ImageFrame {
  const imageAspect = imageWidth / imageHeight;
  const containerAspect = containerWidth / containerHeight;
  const width =
    containerAspect > imageAspect ? containerHeight * imageAspect : containerWidth;
  const height =
    containerAspect > imageAspect ? containerHeight : containerWidth / imageAspect;

  return {
    left: (containerWidth - width) / 2,
    top: (containerHeight - height) / 2,
    width,
    height,
  };
}

/**
 * Before / After 비교 슬라이더
 * - tapFocusMode 꺼짐: 포인터로 핸들 드래그·배경 탭으로 분할선만 이동 (초점 변경 없음)
 * - tapFocusMode 켜짐: 블러 결과만 표시, 탭으로 초점만 지정
 */
export default function CompareSlider({
  originalImage,
  resultCanvas,
  resultVersion,
  tapFocusMode,
  compareMode,
  subjectOutline,
  focusPoint = null,
  onTapFocus,
  onBoxFocus,
}: CompareSliderProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const beforeCanvasRef = useRef<HTMLCanvasElement>(null);
  const afterCanvasRef = useRef<HTMLCanvasElement>(null);

  const [splitX, setSplitX] = useState(0.5);
  const [imageFrame, setImageFrame] = useState<ImageFrame | null>(null);
  const handleDraggingRef = useRef(false);
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const movedPastThresholdRef = useRef(false);
  // tapFocusMode에서 드래그 중인 박스를 화면(컨테이너 기준 px)에 실시간으로 그리기 위한 상태
  const [dragBoxPixels, setDragBoxPixels] = useState<{
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  } | null>(null);

  const updateImageFrame = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    const next = getContainedImageFrame(
      rect.width,
      rect.height,
      originalImage.naturalWidth,
      originalImage.naturalHeight
    );

    setImageFrame((prev) => {
      if (
        prev &&
        Math.abs(prev.left - next.left) < 0.5 &&
        Math.abs(prev.top - next.top) < 0.5 &&
        Math.abs(prev.width - next.width) < 0.5 &&
        Math.abs(prev.height - next.height) < 0.5
      ) {
        return prev;
      }
      return next;
    });
  }, [originalImage]);

  useEffect(() => {
    updateImageFrame();
    const el = containerRef.current;
    if (!el) return;

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => updateImageFrame());
    observer?.observe(el);
    window.addEventListener("resize", updateImageFrame);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateImageFrame);
    };
  }, [updateImageFrame]);

  useEffect(() => {
    const canvas = beforeCanvasRef.current;
    if (!canvas) return;
    const { width, height } = getImageSize(originalImage, PREVIEW_MAX_EDGE);
    resizeCanvas(canvas, width, height);
    const ctx = canvas.getContext("2d");
    ctx?.clearRect(0, 0, width, height);
    ctx?.drawImage(originalImage, 0, 0, width, height);
  }, [originalImage]);

  useEffect(() => {
    const canvas = afterCanvasRef.current;
    if (!canvas) return;
    const { width, height } = resultCanvas;
    resizeCanvas(canvas, width, height);
    const ctx = canvas.getContext("2d");
    ctx?.clearRect(0, 0, width, height);
    ctx?.drawImage(resultCanvas, 0, 0);
  }, [resultCanvas, resultVersion]);

  const getRelativeX = useCallback(
    (clientX: number): number => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || !imageFrame || !imageFrame.width) return splitX;
      const x = clientX - rect.left - imageFrame.left;
      return Math.max(0, Math.min(1, x / imageFrame.width));
    },
    [imageFrame, splitX]
  );

  const getImagePoint = useCallback(
    (
      clientX: number,
      clientY: number,
      opts?: { clamp?: boolean }
    ): { xRatio: number; yRatio: number } | null => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return null;

      const frame = getContainedImageFrame(
        rect.width,
        rect.height,
        originalImage.naturalWidth,
        originalImage.naturalHeight
      );
      let xRatio = (clientX - rect.left - frame.left) / frame.width;
      let yRatio = (clientY - rect.top - frame.top) / frame.height;

      if (opts?.clamp) {
        xRatio = Math.max(0, Math.min(1, xRatio));
        yRatio = Math.max(0, Math.min(1, yRatio));
      } else if (xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) {
        return null;
      }

      return { xRatio, yRatio };
    },
    [originalImage]
  );

  const onHandlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (tapFocusMode) return;
      e.stopPropagation();
      e.preventDefault();
      handleDraggingRef.current = true;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    },
    [tapFocusMode]
  );

  const onHandlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!handleDraggingRef.current || tapFocusMode) return;
      setSplitX(getRelativeX(e.clientX));
    },
    [getRelativeX, tapFocusMode]
  );

  const onHandlePointerUp = useCallback((e: React.PointerEvent) => {
    if (handleDraggingRef.current) {
      handleDraggingRef.current = false;
      try {
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
  }, []);

  const onContainerPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (tapFocusMode) {
        pointerStartRef.current = { x: e.clientX, y: e.clientY };
        movedPastThresholdRef.current = false;
        try {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      } else if (compareMode && !handleDraggingRef.current) {
        pointerStartRef.current = { x: e.clientX, y: e.clientY };
        movedPastThresholdRef.current = false;
      }
    },
    [compareMode, tapFocusMode]
  );

  const onContainerPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const start = pointerStartRef.current;
      if (!start) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_MOVE_THRESHOLD_PX) {
        movedPastThresholdRef.current = true;
      }
      if (handleDraggingRef.current && !tapFocusMode) {
        setSplitX(getRelativeX(e.clientX));
      }
      if (tapFocusMode && movedPastThresholdRef.current) {
        const rect = containerRef.current?.getBoundingClientRect();
        if (rect) {
          setDragBoxPixels({
            x0: Math.min(start.x, e.clientX) - rect.left,
            y0: Math.min(start.y, e.clientY) - rect.top,
            x1: Math.max(start.x, e.clientX) - rect.left,
            y1: Math.max(start.y, e.clientY) - rect.top,
          });
        }
      }
    },
    [getRelativeX, tapFocusMode]
  );

  const onContainerPointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (tapFocusMode) {
        try {
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      }

      if (e.pointerType === "mouse" && e.button !== 0) {
        pointerStartRef.current = null;
        setDragBoxPixels(null);
        return;
      }

      const start = pointerStartRef.current;
      const wasBoxDrag = tapFocusMode && movedPastThresholdRef.current;
      pointerStartRef.current = null;
      setDragBoxPixels(null);

      if (wasBoxDrag && start) {
        movedPastThresholdRef.current = false;
        const startPoint = getImagePoint(start.x, start.y, { clamp: true });
        const endPoint = getImagePoint(e.clientX, e.clientY, { clamp: true });
        if (startPoint && endPoint) {
          onBoxFocus?.({
            xMin: Math.min(startPoint.xRatio, endPoint.xRatio),
            yMin: Math.min(startPoint.yRatio, endPoint.yRatio),
            xMax: Math.max(startPoint.xRatio, endPoint.xRatio),
            yMax: Math.max(startPoint.yRatio, endPoint.yRatio),
          });
        }
        return;
      }

      if (handleDraggingRef.current || movedPastThresholdRef.current || !start) {
        movedPastThresholdRef.current = false;
        return;
      }

      const point = getImagePoint(e.clientX, e.clientY);
      if (!point) {
        movedPastThresholdRef.current = false;
        return;
      }

      if (tapFocusMode) {
        onTapFocus?.(point);
      } else {
        setSplitX(getRelativeX(e.clientX));
      }
      movedPastThresholdRef.current = false;
    },
    [getImagePoint, getRelativeX, onBoxFocus, onTapFocus, tapFocusMode]
  );

  const onContainerPointerCancel = useCallback(
    (e: React.PointerEvent) => {
      if (tapFocusMode) {
        try {
          (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      }
      pointerStartRef.current = null;
      movedPastThresholdRef.current = false;
      handleDraggingRef.current = false;
      setDragBoxPixels(null);
    },
    [tapFocusMode]
  );

  const splitPercent = `${(splitX * 100).toFixed(2)}%`;
  const showSplit = compareMode && !tapFocusMode;
  const focusMarker =
    tapFocusMode && !subjectOutline && focusPoint && imageFrame
      ? {
          left: imageFrame.left + imageFrame.width * focusPoint.xRatio,
          top: imageFrame.top + imageFrame.height * focusPoint.yRatio,
        }
      : null;

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-full select-none overflow-hidden ${
        tapFocusMode
          ? "cursor-crosshair touch-none"
          : showSplit
            ? "cursor-col-resize touch-manipulation"
            : ""
      }`}
      style={{ touchAction: tapFocusMode ? "none" : "manipulation" }}
      onPointerDown={onContainerPointerDown}
      onPointerMove={onContainerPointerMove}
      onPointerUp={onContainerPointerUp}
      onPointerCancel={onContainerPointerCancel}
    >
      <div className="absolute" style={imageFrame ?? { visibility: "hidden" }}>
        <canvas ref={afterCanvasRef} className="absolute inset-0 block h-full w-full" />
        <div
          className="absolute inset-0 overflow-hidden"
          hidden={!showSplit}
          style={{ clipPath: `inset(0 ${(1 - splitX) * 100}% 0 0)` }}
        >
          <canvas
            ref={beforeCanvasRef}
            className="absolute inset-0 block h-full w-full"
          />
        </div>
        {subjectOutline && <SubjectOutline mask={subjectOutline} />}
        {showSplit && (
          <>
            <div
              className="pointer-events-none absolute inset-y-0 z-[2] w-px bg-white"
              style={{ left: splitPercent }}
            />

            <div
              className="editor-focus absolute top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 touch-none rounded-full"
              style={{ left: splitPercent, touchAction: "none" }}
              onPointerDown={onHandlePointerDown}
              onPointerMove={onHandlePointerMove}
              onPointerUp={onHandlePointerUp}
              onPointerCancel={onHandlePointerUp}
              role="slider"
              tabIndex={0}
              aria-label="원본과 결과 비교"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(splitX * 100)}
              onKeyDown={(event) => {
                const change: Record<string, number> = {
                  ArrowLeft: splitX - 0.05,
                  ArrowDown: splitX - 0.05,
                  ArrowRight: splitX + 0.05,
                  ArrowUp: splitX + 0.05,
                  Home: 0,
                  End: 1,
                };
                if (change[event.key] === undefined) return;
                event.preventDefault();
                setSplitX(Math.max(0, Math.min(1, change[event.key])));
              }}
            >
              <div className="flex h-9 w-9 items-center justify-center gap-0.5 rounded-full bg-[#eee9df]">
                <svg width="8" height="12" viewBox="0 0 8 12" fill="none">
                  <path
                    d="M6 1L1 6L6 11"
                    stroke="black"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <svg width="8" height="12" viewBox="0 0 8 12" fill="none">
                  <path
                    d="M2 1L7 6L2 11"
                    stroke="black"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
            </div>
          </>
        )}
      </div>
      {dragBoxPixels && (
        <div
          className="pointer-events-none absolute z-20 border border-[#f7cd87] bg-[#f7cd87]/15"
          style={{
            left: dragBoxPixels.x0,
            top: dragBoxPixels.y0,
            width: dragBoxPixels.x1 - dragBoxPixels.x0,
            height: dragBoxPixels.y1 - dragBoxPixels.y0,
          }}
        />
      )}

      {focusMarker && (
        <div
          className="pointer-events-none absolute z-20"
          style={{
            left: focusMarker.left,
            top: focusMarker.top,
          }}
        >
          <div className="h-5 w-5 -translate-x-1/2 -translate-y-1/2 border border-[#f7cd87] shadow-[0_0_0_1px_#221c13]" />
        </div>
      )}
    </div>
  );
}
