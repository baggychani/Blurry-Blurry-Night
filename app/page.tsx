"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence } from "framer-motion";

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
  const [hasTappedFocus, setHasTappedFocus] = useState(false);
  const [hasSubjectLock, setHasSubjectLock] = useState(false);
  const [hasAutoMatte, setHasAutoMatte] = useState(false);
  const [tapFocusPoint, setTapFocusPoint] = useState<RatioPoint | null>(null);
  const [tapFocusMode, setTapFocusMode] = useState(false);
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
  // 현재 합성에 실제로 쓰이는 마스크(탭 잠금 있으면 그것, 없으면 자동 매팅 결과)
  const subjectMaskRef = useRef<SubjectMask | null>(null);
  // 자동 매팅(BiRefNet) 결과 — 탭 잠금 해제 시 이걸로 되돌아감. 데스크톱+WebGPU 아니면 계속 null.
  const baseSubjectMaskRef = useRef<SubjectMask | null>(null);
  // setHasSubjectLock의 최신값을 콜백/비동기 연속 안에서 stale closure 없이 참조
  const hasSubjectLockRef = useRef(false);
  // 자동 매팅이 늦게 끝났을 때 "그 사이 다른 사진으로 안 바뀌었는지" 확인용
  const currentImageRef = useRef<HTMLImageElement | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileSelectionRef = useRef(0);

  const {
    status: depthStatus,
    progress: depthProgress,
    estimateDepth,
    cancelDepth,
  } = useDepth();
  const {
    available: mattingAvailable,
    status: mattingStatus,
    progress: mattingProgress,
    estimateMatte,
    cancelMatte,
  } = useMatting();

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
        subjectMaskIsManual: hasSubjectLockRef.current,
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
      {
        maxProcessingEdge: PREVIEW_MAX_EDGE,
        subjectMask: hasSubjectLockRef.current ? subjectMaskRef.current : null,
      }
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
        console.log("[App] Depth 추정 성공:", `${result.width}x${result.height}`);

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
    [estimateDepth]
  );

  // 데스크톱에서는 사용자가 요청할 때만 자동 피사체 감지를 실행한다.
  const processMatting = useCallback(
    async (img: HTMLImageElement) => {
      if (!mattingAvailable || isProcessingRef.current || !depthDataRef.current) return;
      try {
        const matte = await estimateMatte(img);
        // 매팅이 끝나기 전에 다른 사진으로 교체됐으면 폐기
        if (currentImageRef.current !== img) return;

        const pixelCount = matte.width * matte.height;
        const binary = new Uint8Array(pixelCount);
        for (let i = 0; i < pixelCount; i++) {
          binary[i] = matte.data[i] > 127 ? 1 : 0;
        }
        const autoMask: SubjectMask = {
          data: binary,
          softData: matte.data,
          width: matte.width,
          height: matte.height,
        };
        baseSubjectMaskRef.current = autoMask;

        // 사용자가 이미 특정 피사체를 탭으로 잠갔다면 그 선택을 덮어쓰지 않는다
        if (!hasSubjectLockRef.current) {
          subjectMaskRef.current = autoMask;
        }
        setHasAutoMatte(true);
      } catch (e) {
        if (currentImageRef.current === img) {
          console.warn("[App] 피사체 자동 감지 실패:", e);
        }
      }
    },
    [estimateMatte, mattingAvailable]
  );

  // ── 이미지 업로드 ─────────────────────────────────────────────────────────
  const handleImageLoad = useCallback(
    async (img: HTMLImageElement, file: File) => {
      originalFileNameRef.current = stripExtension(file.name) || "image";
      currentImageRef.current = img;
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
      subjectMaskRef.current = null;
      baseSubjectMaskRef.current = null;
      setResultVersion(0);
      setMaskMode(false);
      setHistogramData([]);
      setHasTappedFocus(false);
      setHasSubjectLock(false);
      setHasAutoMatte(false);
      hasSubjectLockRef.current = false;
      setTapFocusPoint(null);
      setTapFocusMode(false);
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
    [cancelDepth, cancelMatte, processImage, renderResult]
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
    (selection: RatioPoint | RatioBox) => {
      const depth = depthDataRef.current;
      if (!uploadedImage || !depth || isProcessing) return;

      const box = "xMin" in selection ? selection : null;
      const point =
        "xRatio" in selection
          ? selection
          : {
              xRatio: (selection.xMin + selection.xMax) / 2,
              yRatio: (selection.yMin + selection.yMax) / 2,
            };
      const autoMask = baseSubjectMaskRef.current;
      let subject = autoMask ? selectMatteSubject(autoMask, selection) : null;
      if (!subject) {
        try {
          const region = growRegionFromPoint(
            uploadedImage,
            point.xRatio,
            point.yRatio,
            depth
          );
          if (region && (!box || maskFitsBox(region, box))) subject = region;
        } catch (error) {
          console.warn("[App] 피사체 영역을 찾지 못했습니다.", error);
        }
      }

      const xRadius = 2 / depth.width;
      const yRadius = 2 / depth.height;
      const localArea = box ?? {
        xMin: point.xRatio - xRadius,
        xMax: point.xRatio + xRadius,
        yMin: point.yRatio - yRadius,
        yMax: point.yRatio + yRadius,
      };
      const subjectRange = subject && sampleSubjectDepthRange(depth, subject);
      const nextRange = subjectRange ?? sampleDepthRangeInBox(depth, localArea);
      focusRangeRef.current = nextRange;
      setFocusRange(nextRange);
      setHasTappedFocus(true);
      setTapFocusPoint(point);
      subjectMaskRef.current = subject;
      hasSubjectLockRef.current = Boolean(subject);
      setHasSubjectLock(Boolean(subject));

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
    },
    [uploadedImage, isProcessing, renderResult]
  );

  const handleSubjectLockClear = useCallback(() => {
    // 탭 잠금 해제 시 완전히 마스크가 없어지는 게 아니라 자동 매팅 결과(있다면)로 되돌아감
    subjectMaskRef.current = baseSubjectMaskRef.current;
    hasSubjectLockRef.current = false;
    setHasSubjectLock(false);
    setTapFocusPoint(null);

    if (!uploadedImage || isProcessing || maskMode) return;
    renderResult(uploadedImage, blurRadiusRef.current, { blurInteractive: false });
    setResultVersion((version) => version + 1);
  }, [uploadedImage, isProcessing, maskMode, renderResult]);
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

  return (
    <main
      className="flex flex-col bg-[#0a0f18]"
      style={{ height: "100dvh", overflow: "hidden" }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleNewFileChange}
      />

      <Header status={depthStatus} progress={depthProgress} />

      {/* lg 이상(데스크톱): 사진과 패널을 좌우로, 그 아래 폭에서는 기존처럼 위아래로 */}
      <div className="flex flex-1 flex-col lg:flex-row lg:gap-3 lg:p-3 min-h-0">
        {/* 프리뷰 영역 */}
        <div className="relative mx-2 mt-1 min-h-0 flex-1 overflow-hidden rounded-t-xl border border-slate-800 bg-[#0c111b] lg:m-0 lg:rounded-xl">
          {uploadedImage ? (
            <>
              {/* AI 처리 중 오버레이 */}
              {isProcessing && (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/70 backdrop-blur-sm rounded-2xl">
                  <div className="w-10 h-10 border-2 border-white/20 border-t-white rounded-full animate-spin mb-3" />
                  <p className="text-white text-sm font-medium">AI 분석 중...</p>
                  <p className="text-zinc-400 text-xs mt-1">
                    {depthStatus === "loading_model"
                      ? "거리 분석 모델을 준비하고 있어요"
                      : "거리 정보를 계산하고 있어요"}
                  </p>
                </div>
              )}
              {!isProcessing && depthStatus === "error" && !maskMode && (
                <div className="absolute top-3 inset-x-3 z-20 flex items-center justify-center gap-2 rounded-lg bg-black/85 px-3 py-2 text-sm text-white">
                  <span role="alert">거리 분석에 실패했습니다.</span>
                  <button
                    type="button"
                    className="rounded-md bg-white px-2 py-1 font-medium text-black"
                    onClick={() => {
                      if (!isProcessingRef.current) void processImage(uploadedImage);
                    }}
                  >
                    다시 시도
                  </button>
                </div>
              )}
              {downloadError && (
                <div
                  role="alert"
                  className="absolute bottom-3 inset-x-3 z-20 rounded-lg bg-black/85 px-3 py-2 text-center text-sm text-red-300"
                >
                  사진을 저장하지 못했습니다. 다시 시도해 주세요.
                </div>
              )}
              {fileError && (
                <div
                  role="alert"
                  className="absolute bottom-3 inset-x-3 z-20 rounded-lg bg-black/90 px-3 py-2 text-center text-sm text-rose-300"
                >
                  새 사진을 열지 못했습니다. 다른 파일을 선택해 주세요.
                </div>
              )}

              {/* 마스크 모드 */}
              {maskMode ? (
                <>
                  {/* CompareSlider와 동일: 부모를 꽉 채운 뒤 캔버스만 비율 유지 축소 */}
                  <div className="absolute inset-0 overflow-hidden rounded-2xl">
                    <canvas
                      ref={maskCanvasRef}
                      className="absolute inset-0 block h-full w-full object-contain"
                    />
                  </div>
                  {hasSubjectLock && (
                    <div className="pointer-events-none absolute top-3 inset-x-3 text-center text-xs text-sky-100">
                      <span className="rounded-full bg-slate-950/90 px-3 py-1.5">
                        하늘색 영역은 피사체 보호 범위입니다
                      </span>
                    </div>
                  )}
                  {!isProcessing && !depthDataRef.current && (
                    <div className="absolute top-3 inset-x-0 flex justify-center z-10 pointer-events-none">
                      <div className="bg-black/60 backdrop-blur-sm border border-red-500/40 text-red-300 text-xs font-medium px-3 py-1.5 rounded-lg">
                        거리 맵 추정 실패 — 원본 이미지를 표시합니다
                      </div>
                    </div>
                  )}
                </>
              ) : (
                /* Before/After 비교 슬라이더 — 항상 표시 */
                resultCanvasRef.current && (
                  <div className="absolute inset-0">
                    <CompareSlider
                      originalImage={uploadedImage}
                      resultCanvas={resultCanvasRef.current}
                      tapFocusMode={tapFocusMode}
                      subjectLocked={hasSubjectLock}
                      focusPoint={tapFocusPoint}
                      onTapFocus={handleFocusSelection}
                      onBoxFocus={handleFocusSelection}
                      resultVersion={resultVersion}
                    />
                    {!tapFocusMode && !hasTappedFocus && !isProcessing && (
                      <div className="absolute bottom-4 inset-x-0 flex justify-center pointer-events-none z-10">
                        <div className="flex items-center gap-2 bg-black/70 backdrop-blur-sm border border-white/15 text-white text-xs font-medium px-3.5 py-2 rounded-full shadow-lg">
                          <span className="text-center px-1">
                            「피사체 선택」을 켜고 사진을 탭하거나 드래그하세요
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )
              )}
            </>
          ) : (
            <div className="absolute inset-0 p-4">
              <UploadZone onImageLoad={handleImageLoad} />
            </div>
          )}
        </div>

        <AnimatePresence>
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
              hasSubjectLock={hasSubjectLock}
              mattingAvailable={mattingAvailable && depthStatus === "ready"}
              mattingStatus={mattingStatus}
              mattingProgress={mattingProgress}
              hasAutoMatte={hasAutoMatte}
              onAutoMatting={() => void processMatting(uploadedImage)}
              onSubjectLockClear={handleSubjectLockClear}
              onTapFocusModeToggle={() => setTapFocusMode((v) => !v)}
            />
          )}
        </AnimatePresence>
      </div>
    </main>
  );
}
