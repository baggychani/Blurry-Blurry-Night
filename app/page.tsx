"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import Header from "@/components/Header";
import UploadZone from "@/components/UploadZone";
import BottomSheet from "@/components/BottomSheet";
import CompareSlider from "@/components/CompareSlider";
import { useDepth } from "@/hooks/useDepth";
import { useMatting } from "@/hooks/useMatting";
import {
  compositeBlur,
  drawMaskOverlay,
  downloadCanvas,
  type SubjectMask,
} from "@/lib/webglComposite";
import { growRegionFromPoint } from "@/lib/regionGrow";
import {
  buildInitialSubjectMask,
  buildPromptedSubjectMask,
  findBoxAnchor,
  maskFitsBox,
  selectMatteSubject,
  type RatioBox,
  type RatioPoint,
} from "@/lib/subjectSelection";
import { isMobileLikeDevice } from "@/lib/deviceTier";
import { getExifBlurHint } from "@/lib/exifBlurHint";
import { getImageSize, PREVIEW_MAX_EDGE, resizeCanvas } from "@/lib/previewSize";

/** 탭 투 포커스 시 초점 구간 너비 (UI percent 기준 ±) */
const FOCUS_TAP_WINDOW = 11;
const FINAL_RENDER_DELAY_MS = 180;
const MOBILE_FINAL_RENDER_DELAY_MS = 260;
/** BottomSheet 슬라이더와 동일한 상한 */
const BLUR_MAX = 30;
/** EXIF 힌트가 없을 때의 중립 기본값 */
const NEUTRAL_BLUR_RADIUS = 10;
const INITIAL_FOCUS_BOX = { xMin: 0.3, yMin: 0.28, xMax: 0.7, yMax: 0.76 };

type ActiveSubject = { mask: SubjectMask; source: "automatic" | "manual" };
type SelectionState = { kind: "finding"; progress: number } | { kind: "not_found" } | null;

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function stripExtension(fileName: string): string {
  const dotIndex = fileName.lastIndexOf(".");
  return dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
}

function getFinalRenderDelay(): number {
  return isMobileLikeDevice() ? MOBILE_FINAL_RENDER_DELAY_MS : FINAL_RENDER_DELAY_MS;
}

function depthValueToFocusRange(depthValue: number): [number, number] {
  // UI는 왼쪽=가까움(depth 1), 오른쪽=멀리(depth 0)이므로 depth를 UI percent로 뒤집는다.
  // Math.round로 정수화 → 드래그 핸들과 동일한 표시 포맷 유지
  const focusCenter = clampPercent(100 - (depthValue / 255) * 100);
  return [
    clampPercent(Math.round(focusCenter - FOCUS_TAP_WINDOW)),
    clampPercent(Math.round(focusCenter + FOCUS_TAP_WINDOW)),
  ];
}

function medianDepth(histogram: Uint32Array, count: number): number {
  let cumulative = 0;
  for (let i = 0; i < histogram.length; i++) {
    cumulative += histogram[i];
    if (cumulative > count / 2) return i;
  }
  return 0;
}

/** 박스 영역 depth의 중앙값 — 점 하나보다 depth 노이즈에 훨씬 안정적 */
function sampleDepthRangeInBox(
  depth: { data: Uint8Array; width: number; height: number },
  box: RatioBox
): [number, number] {
  const x0 = Math.max(
    0,
    Math.min(depth.width - 1, Math.round(box.xMin * (depth.width - 1)))
  );
  const x1 = Math.max(
    0,
    Math.min(depth.width - 1, Math.round(box.xMax * (depth.width - 1)))
  );
  const y0 = Math.max(
    0,
    Math.min(depth.height - 1, Math.round(box.yMin * (depth.height - 1)))
  );
  const y1 = Math.max(
    0,
    Math.min(depth.height - 1, Math.round(box.yMax * (depth.height - 1)))
  );

  const histogram = new Uint32Array(256);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      histogram[depth.data[y * depth.width + x]]++;
    }
  }
  return depthValueToFocusRange(medianDepth(histogram, (x1 - x0 + 1) * (y1 - y0 + 1)));
}

function sampleSubjectDepthRange(
  depth: { data: Uint8Array; width: number; height: number },
  mask: SubjectMask
): [number, number] | null {
  const histogram = new Uint32Array(256);
  const step = Math.max(1, Math.floor(Math.sqrt(mask.data.length / 24_000)));
  let count = 0;
  for (let y = 0; y < mask.height; y += step) {
    const row = Math.floor(((y + 0.5) * depth.height) / mask.height);
    for (let x = 0; x < mask.width; x += step) {
      if (!mask.data[y * mask.width + x]) continue;
      const col = Math.floor(((x + 0.5) * depth.width) / mask.width);
      histogram[depth.data[row * depth.width + col]]++;
      count++;
    }
  }
  return count ? depthValueToFocusRange(medianDepth(histogram, count)) : null;
}

/** 피사체 찾기 모델을 쓸 수 없을 때: 자동 윤곽에서 고르거나 색·깊이로 영역을 넓혀 찾는다. */
function findSubjectLocally(
  image: HTMLImageElement,
  depth: { data: Uint8Array; width: number; height: number },
  automaticMask: SubjectMask | null,
  selection: RatioPoint | RatioBox
): SubjectMask | null {
  const fromMatte = automaticMask ? selectMatteSubject(automaticMask, selection) : null;
  if (fromMatte) return fromMatte;
  const box = "xMin" in selection ? selection : null;
  const point = box
    ? { xRatio: (box.xMin + box.xMax) / 2, yRatio: (box.yMin + box.yMax) / 2 }
    : (selection as RatioPoint);
  try {
    const region = growRegionFromPoint(image, point.xRatio, point.yRatio, depth);
    if (region && (!box || maskFitsBox(region, box))) return region;
  } catch (error) {
    console.warn("[App] 피사체 영역을 찾지 못했습니다.", error);
  }
  return null;
}

export default function Home() {
  const [uploadedImage, setUploadedImage] = useState<HTMLImageElement | null>(null);
  const [blurRadius, setBlurRadius] = useState(10);
  const [focusFeather, setFocusFeather] = useState(40);
  const focusFeatherRef = useRef(40);
  // blurRadiusRef: 이벤트 핸들러 내 최신값 동기 참조용 (focusRangeRef와 동일 패턴)
  const blurRadiusRef = useRef(10);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const [fileError, setFileError] = useState(false);
  const isSavingRef = useRef(false);
  const [maskMode, setMaskMode] = useState(false);
  const [bokehShape, setBokehShape] = useState(0);
  const bokehShapeRef = useRef(0);
  const [focusRange, setFocusRange] = useState<[number, number]>([0, 50]);
  const [histogramData, setHistogramData] = useState<number[]>([]);
  const [resultVersion, setResultVersion] = useState(0);
  const [subject, setSubject] = useState<ActiveSubject | null>(null);
  const [showSubjectOutline, setShowSubjectOutline] = useState(true);
  const [compareMode, setCompareMode] = useState(false);
  const [hasAutoMatte, setHasAutoMatte] = useState(false);
  const [tapFocusPoint, setTapFocusPoint] = useState<RatioPoint | null>(null);
  const [tapFocusMode, setTapFocusMode] = useState(false);
  const [selectionState, setSelectionState] = useState<SelectionState>(null);
  const findingSubjectRef = useRef(false);
  // 선택을 취소하거나 다시 시작하면 늦게 도착한 결과를 버린다.
  const selectionAttemptRef = useRef(0);
  // 사진마다 바뀌는 값. 워커가 같은 사진의 분석 결과를 다시 쓸 때 기준으로 삼는다.
  const imageKeyRef = useRef(0);
  const isProcessingRef = useRef(false);
  // ref로 최신 focusRange를 콜백에서 stale closure 없이 참조
  const focusRangeRef = useRef<[number, number]>([0, 50]);

  const depthDataRef = useRef<{
    data: Uint8Array;
    width: number;
    height: number;
  } | null>(null);
  // 다운로드 파일명(blurry_원본명)에 쓸 원본 파일명(확장자 제외)
  const originalFileNameRef = useRef<string>("image");

  // 블러 결과 캔버스 (CompareSlider의 "After"쪽 & 다운로드용)
  const resultCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // 마스크 오버레이 전용 캔버스
  const maskCanvasRef = useRef<HTMLCanvasElement>(null);
  const maskOverlayRafRef = useRef(0);
  const resultInteractiveRafRef = useRef(0);
  const blurCommitTimerRef = useRef<number | null>(null);
  const subjectMaskRef = useRef<SubjectMask | null>(null);
  const baseSubjectMaskRef = useRef<SubjectMask | null>(null);
  const selectionRevisionRef = useRef(0);
  // 자동 매팅이 늦게 끝났을 때 "그 사이 다른 사진으로 안 바뀌었는지" 확인용
  const currentImageRef = useRef<HTMLImageElement | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileSelectionRef = useRef(0);

  const {
    status: depthStatus,
    progress: depthProgress,
    estimateDepth,
    cancelDepth,
    findSubject,
  } = useDepth();
  const {
    available: mattingAvailable,
    status: mattingStatus,
    progress: mattingProgress,
    estimateMatte,
    cancelMatte,
  } = useMatting();

  const applySubject = useCallback(
    (mask: SubjectMask | null, source: ActiveSubject["source"]) => {
      subjectMaskRef.current = mask;
      setSubject(mask ? { mask, source } : null);
    },
    []
  );

  // ── 블러 결과를 resultCanvas에 그리기 ─────────────────────────────────────
  const renderResult = useCallback(
    (
      img: HTMLImageElement,
      blur: number,
      opts?: { blurInteractive?: boolean; exportCanvas?: HTMLCanvasElement }
    ) => {
      const canvas =
        opts?.exportCanvas ??
        (resultCanvasRef.current ??= document.createElement("canvas"));
      const maxOutputEdge = opts?.exportCanvas ? undefined : PREVIEW_MAX_EDGE;
      const depth = depthDataRef.current;

      if (!depth) {
        // Depth 없음 → 원본 그대로
        const { width, height } = getImageSize(img, maxOutputEdge);
        resizeCanvas(canvas, width, height);
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, width, height);
        }
        return;
      }

      compositeBlur(canvas, {
        image: img,
        depthData: depth.data,
        depthWidth: depth.width,
        depthHeight: depth.height,
        blurRadius: blur,
        bokehShape: bokehShapeRef.current,
        focusRange: focusRangeRef.current,
        blurInteractive: opts?.blurInteractive ?? false,
        maxOutputEdge,
        focusFeather: focusFeatherRef.current,
        subjectMask: subjectMaskRef.current,
      });
    },
    []
  );

  // ── 마스크 오버레이를 maskCanvas에 그리기 ─────────────────────────────────
  const renderMaskOverlay = useCallback((img: HTMLImageElement) => {
    const canvas = maskCanvasRef.current;
    if (!canvas) return;
    const depth = depthDataRef.current;

    if (!depth) {
      const { width, height } = getImageSize(img, PREVIEW_MAX_EDGE);
      resizeCanvas(canvas, width, height);
      const ctx = canvas.getContext("2d");
      ctx?.clearRect(0, 0, width, height);
      ctx?.drawImage(img, 0, 0, width, height);
      return;
    }

    drawMaskOverlay(
      canvas,
      img,
      depth.data,
      depth.width,
      depth.height,
      focusRangeRef.current,
      { maxProcessingEdge: PREVIEW_MAX_EDGE }
    );
  }, []);

  /** 초점 슬라이더 드래그 중: 프레임당 1회 (WebGL 오버레이·저해상도 블러) */
  const scheduleFocusLiveUpdate = useCallback(
    (img: HTMLImageElement) => {
      if (maskOverlayRafRef.current) {
        cancelAnimationFrame(maskOverlayRafRef.current);
      }
      maskOverlayRafRef.current = requestAnimationFrame(() => {
        maskOverlayRafRef.current = 0;
        renderMaskOverlay(img);
      });
    },
    [renderMaskOverlay]
  );

  const scheduleResultInteractive = useCallback(
    (img: HTMLImageElement, blur: number) => {
      if (resultInteractiveRafRef.current) {
        cancelAnimationFrame(resultInteractiveRafRef.current);
      }
      if (blurCommitTimerRef.current !== null) {
        window.clearTimeout(blurCommitTimerRef.current);
        blurCommitTimerRef.current = null;
      }
      resultInteractiveRafRef.current = requestAnimationFrame(() => {
        resultInteractiveRafRef.current = 0;
        renderResult(img, blur, { blurInteractive: true });
        setResultVersion((v) => v + 1);
      });
    },
    [renderResult]
  );

  useEffect(() => {
    return () => {
      if (maskOverlayRafRef.current) {
        cancelAnimationFrame(maskOverlayRafRef.current);
      }
      if (resultInteractiveRafRef.current) {
        cancelAnimationFrame(resultInteractiveRafRef.current);
      }
      if (blurCommitTimerRef.current !== null) {
        window.clearTimeout(blurCommitTimerRef.current);
      }
    };
  }, []);

  // ── 이미지 처리 (Depth 추정) ─────────────────────────────────────────────
  const processImage = useCallback(
    async (img: HTMLImageElement) => {
      isProcessingRef.current = true;
      setIsProcessing(true);
      try {
        const result = await estimateDepth(img);
        if (currentImageRef.current !== img) return;
        depthDataRef.current = result;
        const initialMask = result.subject
          ? buildInitialSubjectMask(result.subject)
          : null;
        baseSubjectMaskRef.current = initialMask;
        applySubject(initialMask, "automatic");
        const range =
          (initialMask && sampleSubjectDepthRange(result, initialMask)) ??
          sampleDepthRangeInBox(result, INITIAL_FOCUS_BOX);
        focusRangeRef.current = range;
        setFocusRange(range);

        // 256-bin 히스토그램 계산 → FocusRangeSlider 배경용
        const bins = new Array(256).fill(0) as number[];
        for (let i = 0; i < result.data.length; i++) {
          bins[result.data[i]]++;
        }
        setHistogramData(bins);
      } catch (err) {
        if (currentImageRef.current !== img) return;
        console.error("[App] processImage 오류:", err);
        depthDataRef.current = null;
      } finally {
        if (currentImageRef.current === img) {
          isProcessingRef.current = false;
          setIsProcessing(false);
        }
      }
    },
    [applySubject, estimateDepth]
  );

  // 데스크톱에서는 사용자가 요청할 때만 자동 피사체 감지를 실행한다.
  const processMatting = useCallback(
    async (img: HTMLImageElement) => {
      if (!mattingAvailable || isProcessingRef.current || !depthDataRef.current) return;
      const selectionRevision = selectionRevisionRef.current;
      try {
        const matte = await estimateMatte(img);
        // 매팅이 끝나기 전에 다른 사진으로 교체됐으면 폐기
        if (currentImageRef.current !== img) return;

        const refined = buildInitialSubjectMask(matte);
        if (!refined) return;
        baseSubjectMaskRef.current = refined;

        if (selectionRevision === 0 && selectionRevisionRef.current === 0) {
          applySubject(refined, "automatic");
          const depth = depthDataRef.current;
          const range = depth && sampleSubjectDepthRange(depth, refined);
          if (range) {
            focusRangeRef.current = range;
            setFocusRange(range);
          }
        }
        setHasAutoMatte(true);
      } catch (e) {
        if (currentImageRef.current === img) {
          console.warn("[App] 피사체 자동 감지 실패:", e);
        }
      }
    },
    [applySubject, estimateMatte, mattingAvailable]
  );

  // ── 이미지 업로드 ─────────────────────────────────────────────────────────
  const handleImageLoad = useCallback(
    async (img: HTMLImageElement, file: File) => {
      originalFileNameRef.current = stripExtension(file.name) || "image";
      currentImageRef.current = img;
      imageKeyRef.current++;
      cancelDepth();
      cancelMatte();
      if (maskOverlayRafRef.current) {
        cancelAnimationFrame(maskOverlayRafRef.current);
        maskOverlayRafRef.current = 0;
      }
      if (resultInteractiveRafRef.current) {
        cancelAnimationFrame(resultInteractiveRafRef.current);
        resultInteractiveRafRef.current = 0;
      }
      if (blurCommitTimerRef.current !== null) {
        window.clearTimeout(blurCommitTimerRef.current);
        blurCommitTimerRef.current = null;
      }
      isProcessingRef.current = true;
      setIsProcessing(true);
      depthDataRef.current = null;
      resultCanvasRef.current = null;
      setDownloadError(false);
      applySubject(null, "automatic");
      baseSubjectMaskRef.current = null;
      selectionRevisionRef.current = 0;
      setResultVersion(0);
      setMaskMode(false);
      setHistogramData([]);
      setShowSubjectOutline(true);
      setCompareMode(false);
      setHasAutoMatte(false);
      setTapFocusPoint(null);
      setTapFocusMode(false);
      setSelectionState(null);
      // 새 이미지 업로드 시 초점 범위를 기본값으로 초기화
      focusRangeRef.current = [0, 50];
      setFocusRange([0, 50]);
      renderResult(img, blurRadiusRef.current);
      setUploadedImage(img);

      // EXIF 초점거리/조리개로 이 사진 렌즈에 맞는 기본 블러값을 추정 (실패해도 배수 1로 안전)
      const hint = await getExifBlurHint(file);
      if (currentImageRef.current !== img) return;
      const nextBlur = Math.max(
        0,
        Math.min(BLUR_MAX, Math.round(NEUTRAL_BLUR_RADIUS * hint.multiplier))
      );
      blurRadiusRef.current = nextBlur;
      setBlurRadius(nextBlur);

      await processImage(img);
    },
    [applySubject, cancelDepth, cancelMatte, processImage, renderResult]
  );

  const handleNewImageClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleNewFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      e.target.value = "";
      const selection = ++fileSelectionRef.current;
      setFileError(false);
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        if (selection !== fileSelectionRef.current) {
          URL.revokeObjectURL(url);
          return;
        }
        Promise.resolve(handleImageLoad(img, file)).finally(() => {
          URL.revokeObjectURL(url);
        });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        if (selection === fileSelectionRef.current) setFileError(true);
      };
      img.src = url;
    },
    [handleImageLoad]
  );

  // ── 초점 범위 슬라이더 ────────────────────────────────────────────────────
  const handleFocusRangeChange = useCallback(
    (range: [number, number]) => {
      selectionRevisionRef.current++;
      focusRangeRef.current = range;
      setFocusRange(range);
      if (!uploadedImage || isProcessing) return;
      if (maskMode) {
        scheduleFocusLiveUpdate(uploadedImage);
      } else {
        scheduleResultInteractive(uploadedImage, blurRadius);
      }
    },
    [
      uploadedImage,
      isProcessing,
      maskMode,
      scheduleFocusLiveUpdate,
      scheduleResultInteractive,
      blurRadius,
    ]
  );

  const handleFocusRangeCommit = useCallback(
    (range: [number, number]) => {
      selectionRevisionRef.current++;
      focusRangeRef.current = range;
      setFocusRange(range);
      if (!uploadedImage || isProcessing) return;
      if (maskOverlayRafRef.current) {
        cancelAnimationFrame(maskOverlayRafRef.current);
        maskOverlayRafRef.current = 0;
      }
      if (resultInteractiveRafRef.current) {
        cancelAnimationFrame(resultInteractiveRafRef.current);
        resultInteractiveRafRef.current = 0;
      }
      if (maskMode) {
        renderMaskOverlay(uploadedImage);
      } else {
        renderResult(uploadedImage, blurRadius, { blurInteractive: false });
      }
      setResultVersion((v) => v + 1);
    },
    [uploadedImage, isProcessing, maskMode, blurRadius, renderMaskOverlay, renderResult]
  );

  const handleFocusSelection = useCallback(
    async (selection: RatioPoint | RatioBox) => {
      const depth = depthDataRef.current;
      const img = uploadedImage;
      if (!img || !depth || isProcessing || findingSubjectRef.current) return;
      findingSubjectRef.current = true;
      const attempt = ++selectionAttemptRef.current;
      setSelectionState({ kind: "finding", progress: 0 });

      let subject: SubjectMask | null = null;
      try {
        const matte = await findSubject(
          img,
          "xMin" in selection
            ? {
                kind: "box",
                ...selection,
                anchor: findBoxAnchor(baseSubjectMaskRef.current, selection),
              }
            : { kind: "point", ...selection },
          imageKeyRef.current,
          (progress) => {
            if (attempt === selectionAttemptRef.current) {
              setSelectionState({ kind: "finding", progress });
            }
          }
        );
        if (currentImageRef.current !== img || attempt !== selectionAttemptRef.current) return;
        if (matte.width) subject = buildPromptedSubjectMask(matte, selection);
      } catch (error) {
        if (currentImageRef.current !== img || attempt !== selectionAttemptRef.current) return;
        console.warn("[App] 피사체 찾기 모델을 쓰지 못해 간이 선택으로 대신합니다.", error);
        subject = findSubjectLocally(img, depth, baseSubjectMaskRef.current, selection);
      } finally {
        findingSubjectRef.current = false;
      }

      // 못 찾으면 기존 피사체를 그대로 두고 선택 모드에 남는다.
      if (!subject) {
        setSelectionState({ kind: "not_found" });
        return;
      }

      selectionRevisionRef.current++;
      const range = sampleSubjectDepthRange(depth, subject);
      if (range) {
        focusRangeRef.current = range;
        setFocusRange(range);
      }
      setTapFocusPoint(null);
      applySubject(subject, "manual");
      setShowSubjectOutline(true);
      setSelectionState(null);
      setTapFocusMode(false);

      if (resultInteractiveRafRef.current) {
        cancelAnimationFrame(resultInteractiveRafRef.current);
        resultInteractiveRafRef.current = 0;
      }
      if (blurCommitTimerRef.current !== null) {
        window.clearTimeout(blurCommitTimerRef.current);
        blurCommitTimerRef.current = null;
      }
      renderResult(img, blurRadiusRef.current);
      setResultVersion((version) => version + 1);
    },
    [applySubject, findSubject, uploadedImage, isProcessing, renderResult]
  );

  const handleSubjectLockClear = useCallback(() => {
    selectionRevisionRef.current++;
    applySubject(null, "manual");
    setTapFocusPoint(null);

    if (!uploadedImage || isProcessing || maskMode) return;
    renderResult(uploadedImage, blurRadiusRef.current, { blurInteractive: false });
    setResultVersion((version) => version + 1);
  }, [applySubject, uploadedImage, isProcessing, maskMode, renderResult]);
  const handleBlurChange = useCallback(
    (value: number) => {
      blurRadiusRef.current = value;
      setBlurRadius(value);

      if (blurCommitTimerRef.current !== null) {
        window.clearTimeout(blurCommitTimerRef.current);
        blurCommitTimerRef.current = null;
      }

      if (uploadedImage && !isProcessing && !maskMode) {
        scheduleResultInteractive(uploadedImage, value);
        blurCommitTimerRef.current = window.setTimeout(() => {
          blurCommitTimerRef.current = null;
          renderResult(uploadedImage, value, { blurInteractive: false });
          setResultVersion((version) => version + 1);
        }, getFinalRenderDelay());
      }
    },
    [uploadedImage, isProcessing, maskMode, scheduleResultInteractive, renderResult]
  );

  const handleFocusFeatherChange = useCallback(
    (value: number) => {
      focusFeatherRef.current = value;
      setFocusFeather(value);

      if (blurCommitTimerRef.current !== null) {
        window.clearTimeout(blurCommitTimerRef.current);
        blurCommitTimerRef.current = null;
      }

      if (uploadedImage && !isProcessing && !maskMode) {
        scheduleResultInteractive(uploadedImage, blurRadiusRef.current);
        blurCommitTimerRef.current = window.setTimeout(() => {
          blurCommitTimerRef.current = null;
          renderResult(uploadedImage, blurRadiusRef.current, {
            blurInteractive: false,
          });
          setResultVersion((version) => version + 1);
        }, getFinalRenderDelay());
      }
    },
    [uploadedImage, isProcessing, maskMode, scheduleResultInteractive, renderResult]
  );

  useEffect(() => {
    if (!uploadedImage || isProcessing) return;
    if (maskMode) {
      renderMaskOverlay(uploadedImage);
      return;
    }
    if (resultInteractiveRafRef.current) {
      cancelAnimationFrame(resultInteractiveRafRef.current);
      resultInteractiveRafRef.current = 0;
    }
    if (blurCommitTimerRef.current !== null) {
      window.clearTimeout(blurCommitTimerRef.current);
      blurCommitTimerRef.current = null;
    }
    renderResult(uploadedImage, blurRadiusRef.current);
    setResultVersion((version) => version + 1);
  }, [
    uploadedImage,
    isProcessing,
    maskMode,
    bokehShape,
    hasAutoMatte,
    renderResult,
    renderMaskOverlay,
  ]);

  // ── 마스크 모드 토글 ─────────────────────────────────────────────────────
  const handleMaskModeToggle = useCallback(() => {
    const next = !maskMode;
    if (!next) {
      if (maskOverlayRafRef.current) {
        cancelAnimationFrame(maskOverlayRafRef.current);
        maskOverlayRafRef.current = 0;
      }
    }
    setMaskMode(next);
  }, [maskMode]);

  // ── 다운로드 ─────────────────────────────────────────────────────────────
  const handleDownload = useCallback(async () => {
    if (!uploadedImage || isSavingRef.current || isProcessingRef.current) return;
    isSavingRef.current = true;
    setIsSaving(true);
    setDownloadError(false);
    const filename = `blurry_${originalFileNameRef.current}`;
    const exportCanvas = document.createElement("canvas");
    try {
      renderResult(uploadedImage, blurRadiusRef.current, { exportCanvas });
      await downloadCanvas(exportCanvas, filename, "jpeg", 0.98);
    } catch (error) {
      if (currentImageRef.current === uploadedImage) setDownloadError(true);
      console.error("[App] JPEG 저장 실패:", error);
    } finally {
      resizeCanvas(exportCanvas, 1, 1);
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [uploadedImage, renderResult]);

  const selectionMessage =
    selectionState?.kind === "finding"
      ? selectionState.progress > 0 && selectionState.progress < 100
        ? `피사체 찾기 준비 중 · ${selectionState.progress}%`
        : "피사체 찾는 중…"
      : selectionState?.kind === "not_found"
        ? "피사체를 찾지 못했습니다. 조금 더 넓게 감싸 보세요."
        : "바꿀 피사체를 드래그해서 감싸거나 눌러서 고르세요.";

  return (
    <main className="flex flex-col" style={{ height: "100dvh", overflow: "hidden" }}>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleNewFileChange}
      />

      <Header />

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="editor-stage relative min-h-0 flex-1 overflow-hidden">
            {!uploadedImage ? (
              <div className="absolute inset-0 p-4">
                <UploadZone onImageLoad={handleImageLoad} />
              </div>
            ) : maskMode ? (
              <canvas
                ref={maskCanvasRef}
                className="absolute inset-0 block h-full w-full object-contain"
              />
            ) : (
              resultCanvasRef.current && (
                <div className="absolute inset-0 lg:inset-3">
                  <CompareSlider
                    originalImage={uploadedImage}
                    resultCanvas={resultCanvasRef.current}
                    tapFocusMode={tapFocusMode}
                    compareMode={compareMode}
                    subjectOutline={showSubjectOutline ? (subject?.mask ?? null) : null}
                    focusPoint={subject ? null : tapFocusPoint}
                    onTapFocus={handleFocusSelection}
                    onBoxFocus={handleFocusSelection}
                    resultVersion={resultVersion}
                  />
                </div>
              )
            )}
          </div>

          {uploadedImage && (
            <div className="editor-toolbar editor-divider flex min-h-12 shrink-0 items-center justify-between gap-3 border-t px-3 py-1.5 sm:px-5">
              <div className="editor-muted text-xs" role="status">
                {fileError
                  ? "새 사진을 열지 못했습니다."
                  : downloadError
                    ? "사진을 저장하지 못했습니다."
                    : isProcessing
                      ? depthStatus === "loading_model" && depthProgress > 0
                        ? `분석 준비 중 · ${depthProgress}%`
                        : "사진 분석 중…"
                      : depthStatus === "error"
                        ? "사진을 분석하지 못했습니다."
                        : maskMode
                          ? "거리 맵"
                          : tapFocusMode
                            ? selectionMessage
                            : compareMode
                              ? "왼쪽 원본 · 오른쪽 결과"
                              : `${uploadedImage.naturalWidth} × ${uploadedImage.naturalHeight}`}
              </div>
              {depthStatus === "error" && !isProcessing ? (
                <button
                  type="button"
                  className="editor-action shrink-0"
                  onClick={() => {
                    if (!isProcessingRef.current) void processImage(uploadedImage);
                  }}
                >
                  다시 시도
                </button>
              ) : maskMode ? (
                <button
                  type="button"
                  className="editor-action shrink-0"
                  onClick={handleMaskModeToggle}
                >
                  편집 화면
                </button>
              ) : (
                <button
                  type="button"
                  className="editor-action shrink-0"
                  disabled={isProcessing || tapFocusMode}
                  aria-pressed={compareMode && !tapFocusMode}
                  onClick={() => setCompareMode((value) => !value)}
                >
                  전후 비교
                </button>
              )}
            </div>
          )}
        </div>

        {uploadedImage && (
          <BottomSheet
            blurRadius={blurRadius}
            onBlurChange={handleBlurChange}
            focusFeather={focusFeather}
            onFocusFeatherChange={handleFocusFeatherChange}
            onNewImage={handleNewImageClick}
            onDownload={handleDownload}
            isProcessing={isProcessing}
            isSaving={isSaving}
            editingAvailable={depthStatus === "ready"}
            maskMode={maskMode}
            onMaskModeToggle={handleMaskModeToggle}
            bokehShape={bokehShape}
            onBokehShapeChange={(shape) => {
              bokehShapeRef.current = shape;
              setBokehShape(shape);
            }}
            focusRange={focusRange}
            onFocusRangeChange={handleFocusRangeChange}
            onFocusRangeCommit={handleFocusRangeCommit}
            histogramData={histogramData}
            tapFocusMode={tapFocusMode}
            selectionMessage={tapFocusMode ? selectionMessage : null}
            subjectSource={subject?.source ?? null}
            showSubjectOutline={showSubjectOutline}
            onToggleSubjectOutline={() => setShowSubjectOutline((value) => !value)}
            mattingAvailable={mattingAvailable && depthStatus === "ready"}
            mattingStatus={mattingStatus}
            mattingProgress={mattingProgress}
            hasAutoMatte={hasAutoMatte}
            onAutoMatting={() => void processMatting(uploadedImage)}
            onSubjectLockClear={handleSubjectLockClear}
            onTapFocusModeToggle={() => {
              selectionAttemptRef.current++;
              setSelectionState(null);
              setTapFocusMode((value) => !value);
            }}
          />
        )}
      </div>
    </main>
  );
}
