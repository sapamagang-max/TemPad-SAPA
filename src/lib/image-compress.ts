export interface CompressedImageResult {
  dataUrl: string;
  originalBytes: number;
  compressedBytes: number;
  savedPercent: number;
  width: number;
  height: number;
  fileName: string;
}

const MAX_LONG_EDGE = 1280;
const SOFT_TARGET_BYTES = 220 * 1024;
const HARD_TARGET_BYTES = 380 * 1024;

function dataUrlToByteLength(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(",");
  const b64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function loadHtmlImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Gagal memuat file gambar di browser."));
    };
    img.src = url;
  });
}

function renderToJpegDataUrl(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  maxEdge: number,
  quality: number
): { dataUrl: string; width: number; height: number } {
  let width = srcW;
  let height = srcH;

  if (width > maxEdge || height > maxEdge) {
    if (width >= height) {
      height = Math.max(1, Math.round((height * maxEdge) / width));
      width = maxEdge;
    } else {
      width = Math.max(1, Math.round((width * maxEdge) / height));
      height = maxEdge;
    }
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Browser tidak mendukung kompresi canvas 2D.");
  }

  // Isi latar putih agar gambar PNG transparan tetap rapi saat dikonversi ke JPEG
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);

  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  return { dataUrl, width, height };
}

/**
 * Mengompresi gambar di sisi browser sebelum diunggah ke Google Drive:
 * - Memperkecil sisi terpanjang ke maks 1280px (tetap tajam untuk teks/struk/chat WA)
 * - Mengonversi ke JPEG kualitas adaptif (target 70 KB – 220 KB)
 */
export async function compressImageForUpload(
  file: File
): Promise<CompressedImageResult> {
  let source: CanvasImageSource;
  let srcW = 0;
  let srcH = 0;
  let bitmapToClose: ImageBitmap | null = null;

  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file);
      source = bmp;
      srcW = bmp.width;
      srcH = bmp.height;
      bitmapToClose = bmp;
    } catch {
      const img = await loadHtmlImage(file);
      source = img;
      srcW = img.naturalWidth || img.width;
      srcH = img.naturalHeight || img.height;
    }
  } else {
    const img = await loadHtmlImage(file);
    source = img;
    srcW = img.naturalWidth || img.width;
    srcH = img.naturalHeight || img.height;
  }

  try {
    let result = renderToJpegDataUrl(source, srcW, srcH, MAX_LONG_EDGE, 0.78);
    let byteLen = dataUrlToByteLength(result.dataUrl);

    if (byteLen > SOFT_TARGET_BYTES) {
      result = renderToJpegDataUrl(source, srcW, srcH, MAX_LONG_EDGE, 0.66);
      byteLen = dataUrlToByteLength(result.dataUrl);
    }

    if (byteLen > HARD_TARGET_BYTES) {
      result = renderToJpegDataUrl(source, srcW, srcH, 1024, 0.56);
      byteLen = dataUrlToByteLength(result.dataUrl);
    }

    const baseName = file.name.replace(/\.[^.]+$/, "") || "bukti";
    const savedPercent =
      file.size > 0
        ? Math.max(0, Math.round((1 - byteLen / file.size) * 100))
        : 0;

    return {
      dataUrl: result.dataUrl,
      originalBytes: file.size,
      compressedBytes: byteLen,
      savedPercent,
      width: result.width,
      height: result.height,
      fileName: `${baseName}.jpg`,
    };
  } finally {
    bitmapToClose?.close();
  }
}
