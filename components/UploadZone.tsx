"use client";

import { useCallback, useRef, useState } from "react";

interface UploadZoneProps {
  onImageLoad: (img: HTMLImageElement, file: File) => void | Promise<void>;
}

export default function UploadZone({ onImageLoad }: UploadZoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const selectionRef = useRef(0);
  const [isDragging, setIsDragging] = useState(false);
  const [decodeError, setDecodeError] = useState(false);

  const processFile = useCallback(
    (file: File) => {
      setDecodeError(false);
      const selection = ++selectionRef.current;
      if (file.type && !file.type.startsWith("image/")) {
        setDecodeError(true);
        return;
      }
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        if (selection !== selectionRef.current) {
          URL.revokeObjectURL(url);
          return;
        }
        Promise.resolve(onImageLoad(img, file)).finally(() => {
          URL.revokeObjectURL(url);
        });
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        if (selection === selectionRef.current) setDecodeError(true);
      };
      img.src = url;
    },
    [onImageLoad]
  );

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processFile(file);
    // 같은 파일 재업로드를 허용하기 위해 input 값 초기화
    e.target.value = "";
  };

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const file = e.dataTransfer.files?.[0];
      if (file) processFile(file);
    },
    [processFile]
  );

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => setIsDragging(false);

  return (
    <div
      className="flex h-full w-full flex-col items-center justify-center px-2 py-5"
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleFileChange}
      />

      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        aria-label="사진 열기"
        className={`
          flex min-h-[12rem] w-full max-w-md flex-col items-center justify-center
          editor-focus rounded-md border px-6 py-8 text-center transition-colors
          ${
            isDragging
              ? "border-[#e2bf85] bg-[#352e24]"
              : "editor-divider editor-panel hover:border-[#8f7956]"
          }
        `}
      >
        <span className="mb-4 flex h-9 w-9 items-center justify-center text-[#e2bf85]">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={1.5}
            stroke="currentColor"
            className="h-6 w-6"
            aria-hidden
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5"
            />
          </svg>
        </span>
        <span className="text-lg font-semibold">사진 열기</span>
        <span className="editor-muted mt-2 text-sm">
          파일을 선택하거나 여기에 끌어다 놓으세요.
        </span>
        <span className="editor-muted mt-1 text-xs">JPEG · PNG · WebP</span>
      </button>
      {decodeError && (
        <p role="alert" className="mt-3 text-sm text-rose-300">
          사진을 열지 못했습니다. JPEG, PNG 또는 WebP 파일을 선택해 주세요.
        </p>
      )}
    </div>
  );
}
