"use client";

import { useId, useState, type CSSProperties } from "react";
import { useIsDesktopLayout } from "@/lib/deviceTier";
import type { ImageInferenceStatus } from "@/hooks/useImageInference";
import FocusRangeSlider from "./FocusRangeSlider";

interface BottomSheetProps {
  blurRadius: number;
  onBlurChange: (value: number) => void;
  focusFeather: number;
  onFocusFeatherChange: (value: number) => void;
  onNewImage: () => void;
  onDownload: () => void;
  isProcessing: boolean;
  isSaving: boolean;
  editingAvailable: boolean;
  maskMode: boolean;
  onMaskModeToggle: () => void;
  bokehShape: number;
  onBokehShapeChange: (shape: number) => void;
  focusRange: [number, number];
  onFocusRangeChange: (range: [number, number]) => void;
  onFocusRangeCommit: (range: [number, number]) => void;
  histogramData: number[];
  tapFocusMode: boolean;
  /** 선택 중일 때 안내·진행 상황 */
  selectionMessage: string | null;
  subjectSource: "automatic" | "manual" | null;
  showSubjectOutline: boolean;
  onToggleSubjectOutline: () => void;
  onSubjectLockClear: () => void;
  onTapFocusModeToggle: () => void;
  mattingAvailable: boolean;
  mattingStatus: ImageInferenceStatus;
  mattingProgress: number;
  hasAutoMatte: boolean;
  onAutoMatting: () => void;
}

const secondaryButton = "editor-action";

const BOKEH_SHAPES = [
  { id: 0, label: "원형" },
  { id: 1, label: "육각형" },
  { id: 2, label: "하트" },
  { id: 3, label: "별" },
];

function BokehShapeGlyph({ shapeId }: { shapeId: number }) {
  const cn = "w-5 h-5 shrink-0";
  switch (shapeId) {
    case 0:
      return (
        <svg viewBox="0 0 24 24" className={cn} aria-hidden>
          <circle cx="12" cy="12" r="6.5" fill="currentColor" />
        </svg>
      );
    case 1:
      return (
        <svg viewBox="0 0 24 24" className={cn} aria-hidden>
          <path
            fill="currentColor"
            d="M12 4.2 17.33 7.3 17.33 13.5 12 16.6 6.67 13.5 6.67 7.3z"
          />
        </svg>
      );
    case 2:
      return (
        <svg viewBox="0 0 24 24" className={cn} aria-hidden>
          <path
            fill="currentColor"
            d="M12 20.35l-.4-.35C7.1 16.1 4 12.55 4 9.25A4.25 4.25 0 0 1 8.25 5c1.45 0 2.85.7 3.75 1.8A4.24 4.24 0 0 1 15.75 5 4.25 4.25 0 0 1 20 9.25c0 3.3-3.1 6.85-7.6 10.75l-.4.35z"
          />
        </svg>
      );
    case 3:
      return (
        <svg viewBox="0 0 24 24" className={cn} aria-hidden>
          <path
            fill="currentColor"
            d="M12 2.8l2.65 6.75h6.95l-5.45 4.15 2.08 6.5L12 16.35 6.77 20.2l2.08-6.5L3.4 9.55h6.95L12 2.8z"
          />
        </svg>
      );
    default:
      return null;
  }
}

function RangeControl({
  label,
  value,
  max,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  max: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block">
      <span className="flex items-center justify-between gap-2 text-sm font-medium">
        {label}
        <span className="editor-muted text-xs tabular-nums" aria-hidden>
          {value}
        </span>
      </span>
      <input
        className="editor-range mt-1 w-full"
        style={{ "--slider-fill": `${(value / max) * 100}%` } as CSSProperties}
        type="range"
        min={0}
        max={max}
        step={1}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </label>
  );
}

export default function BottomSheet(props: BottomSheetProps) {
  const controlsId = useId();
  const [panelOpen, setPanelOpen] = useState(true);
  const isDesktop = useIsDesktopLayout();
  const expanded = isDesktop || panelOpen;
  const disabled = props.isProcessing || !props.editingAvailable;
  const mattingBusy =
    props.mattingStatus === "loading_model" || props.mattingStatus === "estimating";
  const mattingLabel = {
    idle: "윤곽 정밀 분석",
    loading_model: `준비 중 · ${props.mattingProgress}%`,
    estimating: "윤곽 분석 중…",
    ready: props.hasAutoMatte ? "정밀 윤곽 준비됨" : "윤곽 정밀 분석",
    error: "윤곽 분석 다시 시도",
  }[props.mattingStatus];

  return (
    <aside
      aria-label="사진 편집"
      className="editor-panel editor-divider flex w-full shrink-0 flex-col overflow-hidden border-t pb-[env(safe-area-inset-bottom)] lg:w-[320px] lg:border-l lg:border-t-0"
    >
      <div className="editor-divider flex shrink-0 items-center justify-between border-b px-4 py-2.5 lg:px-5 lg:py-4">
        <h2 className="text-sm font-semibold lg:text-base">편집</h2>
        <button
          type="button"
          className="editor-focus editor-muted min-h-8 rounded-sm px-2 text-sm font-medium lg:hidden"
          aria-expanded={panelOpen}
          aria-controls={controlsId}
          onClick={() => setPanelOpen((open) => !open)}
        >
          {panelOpen ? "접기" : "펼치기"}
        </button>
      </div>
      <div
        id={controlsId}
        hidden={!expanded}
        className="min-h-0 max-h-[39dvh] flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 lg:max-h-none lg:space-y-5 lg:px-5 lg:py-5"
      >
        <section aria-label="피사체">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-medium">피사체</h3>
            {!disabled && (
              <span className="editor-muted text-xs" role="status">
                {props.subjectSource === "automatic"
                  ? "자동 선택"
                  : props.subjectSource === "manual"
                    ? "직접 선택"
                    : "선택된 영역 없음"}
              </span>
            )}
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className={secondaryButton}
              disabled={disabled || props.maskMode}
              aria-pressed={props.tapFocusMode}
              onClick={props.onTapFocusModeToggle}
            >
              {props.tapFocusMode
                ? "취소"
                : props.subjectSource
                  ? "다시 선택"
                  : "피사체 선택"}
            </button>
            {props.subjectSource && !props.tapFocusMode && (
              <>
                <button
                  type="button"
                  className={secondaryButton}
                  disabled={props.maskMode}
                  aria-pressed={props.showSubjectOutline}
                  onClick={props.onToggleSubjectOutline}
                >
                  윤곽 표시
                </button>
                <button
                  type="button"
                  className="editor-focus editor-muted rounded-sm px-1.5 text-xs hover:text-white disabled:opacity-50"
                  disabled={props.maskMode}
                  onClick={props.onSubjectLockClear}
                >
                  해제
                </button>
              </>
            )}
          </div>
          {props.selectionMessage && (
            <p className="editor-muted mt-2 text-xs" role="status">
              {props.selectionMessage}
            </p>
          )}
        </section>

        <div className="editor-divider border-t pt-4">
          <RangeControl
            label="블러 강도"
            value={props.blurRadius}
            max={30}
            disabled={disabled || props.maskMode}
            onChange={props.onBlurChange}
          />
        </div>

        <section aria-label="초점">
          <h3 className="mb-2 text-sm font-medium">초점 범위</h3>
          <FocusRangeSlider
            value={props.focusRange}
            onChange={props.onFocusRangeChange}
            onCommit={props.onFocusRangeCommit}
            histogramData={props.histogramData}
            disabled={disabled}
          />
        </section>

        <details className="editor-divider border-t pt-2">
          <summary className="editor-focus editor-muted min-h-10 cursor-pointer rounded-sm py-2 text-sm font-medium">
            추가 조정
          </summary>
          <div className="space-y-4 pb-1 pt-2">
            <RangeControl
              label="경계 부드러움"
              value={props.focusFeather}
              max={100}
              disabled={disabled || props.maskMode}
              onChange={props.onFocusFeatherChange}
            />
            <fieldset disabled={disabled || props.maskMode}>
              <legend className="mb-2 text-sm font-medium">보케 모양</legend>
              <div className="grid grid-cols-4 gap-1.5">
                {BOKEH_SHAPES.map((shape) => (
                  <button
                    key={shape.id}
                    type="button"
                    aria-pressed={props.bokehShape === shape.id}
                    className={`${secondaryButton} flex min-w-0 flex-col items-center gap-1 px-1 text-xs`}
                    onClick={() => props.onBokehShapeChange(shape.id)}
                  >
                    <BokehShapeGlyph shapeId={shape.id} />
                    {shape.label}
                  </button>
                ))}
              </div>
            </fieldset>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={secondaryButton}
                aria-pressed={props.maskMode}
                disabled={disabled}
                onClick={props.onMaskModeToggle}
              >
                {props.maskMode ? "결과로 돌아가기" : "거리 맵"}
              </button>
              {props.mattingAvailable && (
                <button
                  type="button"
                  className={secondaryButton}
                  onClick={props.onAutoMatting}
                  disabled={props.maskMode || mattingBusy || props.hasAutoMatte}
                  aria-busy={mattingBusy}
                >
                  {mattingLabel}
                </button>
              )}
            </div>
            {props.mattingAvailable && props.mattingStatus === "idle" && (
              <p className="editor-muted text-xs">
                정밀 분석에는 최초 115MB 다운로드가 필요합니다.
              </p>
            )}
            {props.mattingAvailable && props.mattingStatus === "error" && (
              <p role="alert" className="text-xs text-rose-300">
                정밀 윤곽을 구하지 못했습니다.
              </p>
            )}
          </div>
        </details>
      </div>
      <div className="editor-divider grid shrink-0 grid-cols-[1fr_1.35fr] gap-2 border-t px-4 py-2.5 lg:mt-auto lg:px-5 lg:py-4">
        <button type="button" className={secondaryButton} onClick={props.onNewImage}>
          새 사진
        </button>
        <button
          type="button"
          onClick={props.onDownload}
          disabled={props.isProcessing || props.isSaving || props.maskMode}
          className="editor-primary px-3"
        >
          {props.isSaving
            ? "저장 중…"
            : props.editingAvailable
              ? "JPEG 저장"
              : "원본 JPEG 저장"}
        </button>
      </div>
    </aside>
  );
}
