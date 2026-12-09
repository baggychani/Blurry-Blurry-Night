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
  hasSubjectLock: boolean;
  onSubjectLockClear: () => void;
  onTapFocusModeToggle: () => void;
  mattingAvailable: boolean;
  mattingStatus: ImageInferenceStatus;
  mattingProgress: number;
  hasAutoMatte: boolean;
  onAutoMatting: () => void;
}

const secondaryButton =
  "min-h-10 rounded-lg border border-slate-700 bg-slate-800/65 px-3 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-300 disabled:opacity-50 aria-pressed:border-sky-400 aria-pressed:bg-sky-950 aria-pressed:text-sky-100";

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
      <span className="flex items-center justify-between gap-2 text-sm font-medium text-slate-100">
        {label}
        <span
          className="rounded-md bg-slate-800 px-2 py-0.5 text-xs tabular-nums text-slate-200"
          aria-hidden
        >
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
    idle: "피사체 자동 감지",
    loading_model: `모델 다운로드 중 (${props.mattingProgress}%)`,
    estimating: "피사체 감지 중…",
    ready: props.hasAutoMatte ? "피사체 감지 완료" : "피사체 자동 감지",
    error: "피사체 감지 다시 시도",
  }[props.mattingStatus];

  return (
    <aside
      aria-label="사진 편집"
      className="mx-auto flex w-full max-w-3xl shrink-0 flex-col overflow-hidden rounded-t-2xl border border-slate-800 bg-[#111722] pb-[env(safe-area-inset-bottom)] lg:mx-0 lg:w-[344px] lg:max-w-none lg:rounded-2xl"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-slate-800 px-4 py-2.5 lg:px-5 lg:py-4">
        <h2 className="text-sm font-semibold text-slate-100 lg:text-base">사진 편집</h2>
        <button
          type="button"
          className="min-h-8 rounded-md px-2 text-sm font-medium text-slate-300 focus-visible:outline focus-visible:outline-sky-300 lg:hidden"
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
        className="min-h-0 max-h-[38dvh] flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 lg:max-h-none lg:space-y-5 lg:px-5 lg:py-5"
      >
        <RangeControl
          label="블러 강도"
          value={props.blurRadius}
          max={30}
          disabled={disabled || props.maskMode}
          onChange={props.onBlurChange}
        />

        <section aria-label="초점">
          <p className="mb-2 text-sm font-medium text-slate-100">초점 범위</p>
          <FocusRangeSlider
            value={props.focusRange}
            onChange={props.onFocusRangeChange}
            onCommit={props.onFocusRangeCommit}
            histogramData={props.histogramData}
            disabled={disabled}
          />
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className={secondaryButton}
              disabled={disabled || props.maskMode}
              aria-pressed={props.tapFocusMode}
              onClick={props.onTapFocusModeToggle}
            >
              피사체 선택
            </button>
            {props.hasSubjectLock && (
              <button
                type="button"
                className={secondaryButton}
                disabled={disabled || props.maskMode}
                onClick={props.onSubjectLockClear}
              >
                잠금 해제
              </button>
            )}
          </div>
        </section>

        <details className="group border-t border-slate-800 pt-2">
          <summary className="min-h-10 cursor-pointer rounded-md py-2 text-sm font-medium text-slate-200 focus-visible:outline focus-visible:outline-sky-300">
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
              <legend className="mb-2 text-sm font-medium text-slate-100">
                보케 모양
              </legend>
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
              <p className="text-xs text-slate-300">
                자동 감지는 처음 실행할 때 모델 약 115MB를 다운로드합니다.
              </p>
            )}
            {props.mattingAvailable && props.mattingStatus === "error" && (
              <p role="alert" className="text-xs text-rose-300">
                자동 감지에 실패했습니다. 사진에서 직접 피사체를 선택할 수 있습니다.
              </p>
            )}
          </div>
        </details>
      </div>
      <div className="grid shrink-0 grid-cols-[1fr_1.35fr] gap-2 border-t border-slate-800 bg-[#111722] px-4 py-2.5 lg:mt-auto lg:px-5 lg:py-4">
        <button type="button" className={secondaryButton} onClick={props.onNewImage}>
          새 사진
        </button>
        <button
          type="button"
          onClick={props.onDownload}
          disabled={props.isProcessing || props.isSaving || props.maskMode}
          className="min-h-10 rounded-lg bg-sky-200 px-3 font-semibold text-slate-950 hover:bg-sky-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white disabled:opacity-50"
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
