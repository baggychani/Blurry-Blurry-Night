import { parse } from "exifr";

export interface BlurHint {
  /** 기본 블러 반경(10)에 곱해줄 배수 */
  multiplier: number;
  focalLength35mm?: number;
  fNumber?: number;
}

const NEUTRAL_HINT: BlurHint = { multiplier: 1 };

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * EXIF의 35mm 환산 초점거리·조리개값으로 "이 사진 렌즈에 어울리는" 기본 블러 배수를 추정한다.
 * 진짜 물리 CoC 계산에는 피사체 거리가 필요한데 EXIF에 거의 안 남아있어 불가능하지만,
 * 망원 + 개방 조리개로 찍을수록 배경이 더 흐려지는 경향 정도는 슬라이더 기본값에 반영할 수 있다.
 * 50mm/f5.6을 기준(배수 1)으로 삼는다.
 */
export async function getExifBlurHint(file: File): Promise<BlurHint> {
  try {
    const tags = await parse(file, {
      pick: ["FocalLengthIn35mmFormat", "FNumber", "ApertureValue"],
    });
    if (!tags) return NEUTRAL_HINT;

    const focalLength35mm: number | undefined =
      Number.isFinite(tags.FocalLengthIn35mmFormat) && tags.FocalLengthIn35mmFormat > 0
        ? tags.FocalLengthIn35mmFormat
        : undefined;

    const fNumber: number | undefined =
      Number.isFinite(tags.FNumber) && tags.FNumber > 0
        ? tags.FNumber
        : Number.isFinite(tags.ApertureValue)
          ? 2 ** (tags.ApertureValue / 2)
          : undefined;

    if (!focalLength35mm && !fNumber) return NEUTRAL_HINT;

    const focalFactor = focalLength35mm ? clamp(focalLength35mm / 50, 0.6, 2.2) : 1;
    const apertureFactor = fNumber ? clamp(5.6 / fNumber, 0.5, 2.5) : 1;

    return {
      multiplier: clamp(focalFactor * apertureFactor, 0.6, 3),
      focalLength35mm,
      fNumber,
    };
  } catch (e) {
    console.warn("[exifBlurHint] EXIF 읽기 실패, 기본값 사용:", e);
    return NEUTRAL_HINT;
  }
}
