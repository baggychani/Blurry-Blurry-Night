"use client";

import { useEffect, useRef } from "react";

interface FocusRangeSliderProps {
  value: [number, number];
  onChange: (range: [number, number]) => void;
  /** 포인터를 뗄 때(드래그 종료) 풀 품질 렌더 등에 사용 */
  onCommit?: (range: [number, number]) => void;
  histogramData?: number[];
  disabled?: boolean;
}

/** 모바일 권장 최소 터치 폭 (약 44px) */
const EDGE_HIT = 44;

/** 히스토그램 트랙 높이 */
const TRACK_H = 46;

/** 막대 최대 높이 비율 (트랙 대비, 낮출수록 더 낮은 히스토그램) */
const BAR_MAX_FRAC = 0.68;

/** 초점 윈도우 안쪽 테두리 (inset ring) */
const INSET_RING = "inset 0 0 0 1px #e2bf85";

export default function FocusRangeSlider({
  value,
  onChange,
  onCommit,
  histogramData,
  disabled = false,
}: FocusRangeSliderProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef<[number, number]>(value);
  const dragRef = useRef<{
    mode: "left" | "right" | "body";
    startPct: number;
    startRange: [number, number];
  } | null>(null);

  const halfHit = EDGE_HIT / 2;

  useEffect(() => {
    pendingRef.current = value;
  }, [value]);

  /* ── Histogram 캔버스 그리기 ───────────────────────────────────────────── */
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let rafId: number | undefined;
    let retryCount = 0;

    const paint = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio ?? 1;
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.scale(dpr, dpr);
      const W = rect.width;
      const H = rect.height;

      ctx.fillStyle = "#181715";
      ctx.fillRect(0, 0, W, H);

      if (histogramData && histogramData.length > 0) {
        const bins = histogramData.length;
        const maxCount = Math.max(...histogramData);
        if (maxCount > 0) {
          const bw = W / bins;
          ctx.fillStyle = "#a9a092";
          for (let i = 0; i < bins; i++) {
            const bh = (histogramData[i] / maxCount) * H * BAR_MAX_FRAC;
            const x = W - (i + 1) * bw;
            ctx.fillRect(x, H - bh, bw + 0.5, bh);
          }
        }
      }
    };

    // BottomSheet 진입 애니메이션 등으로 레이아웃이 아직 확정되지 않은 프레임에서
    // getBoundingClientRect()가 0을 반환하면 다음 프레임에 재시도한다.
    // ResizeObserver는 치수 변경 시 추가 트리거를 제공한다.
    const draw = () => {
      rafId = undefined;
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        if (retryCount < 12) {
          retryCount++;
          rafId = requestAnimationFrame(draw);
        }
        return;
      }
      retryCount = 0;
      paint();
    };

    rafId = requestAnimationFrame(draw);
    const ro = new ResizeObserver(paint);
    ro.observe(canvas);
    return () => {
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [histogramData]);

  const getPercent = (clientX: number): number => {
    if (!containerRef.current) return 0;
    const rect = containerRef.current.getBoundingClientRect();
    return rect.width
      ? Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100))
      : 0;
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const hadDrag = dragRef.current !== null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    if (hadDrag && onCommit) {
      onCommit(pendingRef.current);
    }
  };

  const makeHandlers = (mode: "left" | "right" | "body") => ({
    onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      pendingRef.current = [value[0], value[1]];
      dragRef.current = {
        mode,
        startPct: getPercent(e.clientX),
        startRange: [value[0], value[1]],
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
      const drag = dragRef.current;
      if (!drag || !e.currentTarget.hasPointerCapture(e.pointerId) || disabled) return;
      const pct = getPercent(e.clientX);
      const { mode: m, startPct, startRange } = drag;
      let next: [number, number];
      if (m === "left") {
        next = [Math.round(Math.min(pct, value[1] - 6)), value[1]];
      } else if (m === "right") {
        next = [value[0], Math.round(Math.max(pct, value[0] + 6))];
      } else {
        const w = startRange[1] - startRange[0];
        const delta = pct - startPct;
        const newMin = Math.max(0, Math.min(100 - w, startRange[0] + delta));
        next = [Math.round(newMin), Math.round(newMin + w)];
      }
      onChange(next);
      pendingRef.current = next;
    },
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
  });

  const [min, max] = value;
  const adjustWithKeyboard = (e: React.KeyboardEvent, handle: "left" | "right") => {
    if (disabled) return;
    const low = handle === "left" ? 0 : min + 6;
    const high = handle === "left" ? max - 6 : 100;
    const current = handle === "left" ? min : max;
    const values: Record<string, number> = {
      ArrowLeft: current - 1,
      ArrowDown: current - 1,
      ArrowRight: current + 1,
      ArrowUp: current + 1,
      PageDown: current - 10,
      PageUp: current + 10,
      Home: low,
      End: high,
    };
    const requested = values[e.key];
    if (requested === undefined) return;
    e.preventDefault();
    const position = Math.min(high, Math.max(low, requested));
    const next: [number, number] = handle === "left" ? [position, max] : [min, position];
    pendingRef.current = next;
    if (onCommit) onCommit(next);
    else onChange(next);
  };

  return (
    <div
      className={
        disabled
          ? "opacity-40 pointer-events-none select-none"
          : "select-none touch-manipulation"
      }
    >
      <div
        ref={containerRef}
        className="relative rounded-lg overflow-hidden touch-none"
        style={{ height: TRACK_H, WebkitTouchCallout: "none" as const }}
      >
        <canvas ref={canvasRef} className="absolute inset-0 w-full h-full" />

        <div
          className="absolute inset-y-0 left-0 bg-black/55 pointer-events-none"
          style={{ width: `${min}%` }}
        />

        <div
          className="absolute inset-y-0 right-0 bg-black/55 pointer-events-none"
          style={{ width: `${100 - max}%` }}
        />

        {/* 선택 윈도우: 안쪽으로 두꺼운 테두리 (inset ring) */}
        <div
          className="absolute inset-y-0 pointer-events-none rounded-[inherit]"
          style={{
            left: `${min}%`,
            width: `${max - min}%`,
            boxShadow: INSET_RING,
          }}
        />

        <div
          {...makeHandlers("left")}
          className="absolute inset-y-0 z-20 flex cursor-ew-resize items-center justify-center focus-visible:bg-[#e2bf85]/30"
          style={{ left: `calc(${min}% - ${halfHit}px)`, width: EDGE_HIT }}
          role="slider"
          aria-label="초점 범위 왼쪽"
          aria-valuemin={0}
          aria-valuemax={max - 6}
          aria-valuenow={min}
          aria-disabled={disabled}
          tabIndex={disabled ? -1 : 0}
          onKeyDown={(event) => adjustWithKeyboard(event, "left")}
        >
          <div className="w-0.5 h-8 rounded-full bg-white/95 shadow pointer-events-none" />
        </div>

        <div
          {...makeHandlers("body")}
          className="absolute inset-y-0 z-10 cursor-grab active:cursor-grabbing"
          style={{
            left: `calc(${min}% + ${halfHit}px)`,
            width: `max(0px, calc(${max - min}% - ${EDGE_HIT}px))`,
          }}
        />

        <div
          {...makeHandlers("right")}
          className="absolute inset-y-0 z-20 flex cursor-ew-resize items-center justify-center focus-visible:bg-[#e2bf85]/30"
          style={{ left: `calc(${max}% - ${halfHit}px)`, width: EDGE_HIT }}
          role="slider"
          aria-label="초점 범위 오른쪽"
          aria-valuemin={min + 6}
          aria-valuemax={100}
          aria-valuenow={max}
          aria-disabled={disabled}
          tabIndex={disabled ? -1 : 0}
          onKeyDown={(event) => adjustWithKeyboard(event, "right")}
        >
          <div className="w-0.5 h-8 rounded-full bg-white/95 shadow pointer-events-none" />
        </div>
      </div>

      <div className="flex justify-between items-center mt-1.5">
        <span className="editor-muted text-xs">← 가까이</span>
        <span className="editor-muted text-xs tabular-nums">
          {min}% - {max}%
        </span>
        <span className="editor-muted text-xs">멀리 →</span>
      </div>
    </div>
  );
}
