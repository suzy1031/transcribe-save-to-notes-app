import { deflateSync, inflateSync } from "node:zlib";
import { IMAGE_MIME_JPEG, IMAGE_MIME_PNG } from "../const.ts";

export interface ExtractedPdfImage {
  index: number;
  width: number;
  height: number;
  mediaType: typeof IMAGE_MIME_JPEG | typeof IMAGE_MIME_PNG;
  ext: ".jpg" | ".png";
  bytes: Uint8Array;
}

export interface ExtractPdfImagesOptions {
  minDimension?: number;
  maxImages?: number;
  maxImageBytes?: number;
}

interface PdfObjectEntry {
  objNum: number;
  dict: string;
  bodyText: string;
  streamBytes: Uint8Array | null;
}

const DEFAULT_MIN_DIMENSION = 80;
const DEFAULT_MAX_IMAGES = 8;
const DEFAULT_MAX_EXTRACTED_IMAGE_BYTES = 5 * 1024 * 1024;

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createPngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(4 + 4 + data.length + 4);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return chunk;
}

/**
 * Raw ピクセルデータ（Grayscale / RGB / RGBA）を非圧縮フィルタ 0 の PNG バイナリへエンコードする。
 */
export function encodePng(
  width: number,
  height: number,
  colorType: 0 | 2 | 4 | 6,
  channels: number,
  pixels: Uint8Array,
): Uint8Array {
  const rowBytes = width * channels;
  const scanlines = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const destOffset = y * (rowBytes + 1);
    scanlines[destOffset] = 0; // filter type: None
    scanlines.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), destOffset + 1);
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const idat = deflateSync(scanlines);
  const chunks = [
    PNG_SIGNATURE,
    createPngChunk("IHDR", ihdr),
    createPngChunk("IDAT", idat),
    createPngChunk("IEND", new Uint8Array(0)),
  ];

  const totalLength = chunks.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of chunks) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function parsePdfObjects(pdfBytes: Uint8Array): Map<number, PdfObjectEntry> {
  const buffer = Buffer.from(pdfBytes.buffer, pdfBytes.byteOffset, pdfBytes.byteLength);
  const latin1 = buffer.toString("latin1");
  const objects = new Map<number, PdfObjectEntry>();

  const objStartRe = /(\d+)\s+(\d+)\s+obj\b/g;
  for (const match of latin1.matchAll(objStartRe)) {
    const objNum = Number(match[1]);
    const bodyStart = (match.index ?? 0) + match[0].length;
    const endObjIdx = latin1.indexOf("endobj", bodyStart);
    if (endObjIdx === -1) continue;

    const bodyText = latin1.slice(bodyStart, endObjIdx);
    const streamRelIdx = bodyText.indexOf("stream");
    if (streamRelIdx === -1) {
      objects.set(objNum, { objNum, dict: bodyText, bodyText, streamBytes: null });
      continue;
    }

    const dict = bodyText.slice(0, streamRelIdx);
    let dataStart = bodyStart + streamRelIdx + "stream".length;
    if (pdfBytes[dataStart] === 0x0d && pdfBytes[dataStart + 1] === 0x0a) {
      dataStart += 2;
    } else if (pdfBytes[dataStart] === 0x0a || pdfBytes[dataStart] === 0x0d) {
      dataStart += 1;
    }

    const endStreamRelIdx = bodyText.lastIndexOf("endstream");
    if (endStreamRelIdx === -1) {
      objects.set(objNum, { objNum, dict, bodyText, streamBytes: null });
      continue;
    }

    let dataEnd = bodyStart + endStreamRelIdx;
    if (dataEnd > dataStart && pdfBytes[dataEnd - 1] === 0x0a) dataEnd -= 1;
    if (dataEnd > dataStart && pdfBytes[dataEnd - 1] === 0x0d) dataEnd -= 1;

    objects.set(objNum, {
      objNum,
      dict,
      bodyText,
      streamBytes: pdfBytes.subarray(dataStart, Math.max(dataStart, dataEnd)),
    });
  }

  // `/Length <n>` が直接数値または間接参照で指定されている場合は正確なバイト長に調整する
  for (const entry of objects.values()) {
    if (!entry.streamBytes) continue;
    const directLen = entry.dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
    let declaredLength: number | null = directLen ? Number(directLen[1]) : null;
    if (declaredLength === null) {
      const refLen = entry.dict.match(/\/Length\s+(\d+)\s+\d+\s+R/);
      if (refLen) {
        const refObj = objects.get(Number(refLen[1]));
        const refVal = refObj?.bodyText.trim().match(/^(\d+)$/);
        if (refVal) declaredLength = Number(refVal[1]);
      }
    }
    if (declaredLength !== null && declaredLength >= 0 && declaredLength < entry.streamBytes.length) {
      entry.streamBytes = entry.streamBytes.subarray(0, declaredLength);
    }
  }

  return objects;
}

function parseFilters(dict: string): string[] {
  const arrayMatch = dict.match(/\/Filter\s*\[([^\]]+)\]/);
  if (arrayMatch) {
    return Array.from(arrayMatch[1].matchAll(/\/([A-Za-z0-9]+)/g), (m) => m[1]);
  }
  const singleMatch = dict.match(/\/Filter\s*\/([A-Za-z0-9]+)/);
  return singleMatch ? [singleMatch[1]] : [];
}

function parseIntField(dict: string, name: string): number | null {
  const match = dict.match(new RegExp(`\\/${name}\\s+(\\d+)`));
  return match ? Number(match[1]) : null;
}

function decodeCmykToRgb(cmyk: Uint8Array, pixelCount: number): Uint8Array {
  const rgb = new Uint8Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i += 1) {
    const c = cmyk[i * 4] / 255;
    const m = cmyk[i * 4 + 1] / 255;
    const y = cmyk[i * 4 + 2] / 255;
    const k = cmyk[i * 4 + 3] / 255;
    rgb[i * 3] = Math.round(255 * (1 - c) * (1 - k));
    rgb[i * 3 + 1] = Math.round(255 * (1 - m) * (1 - k));
    rgb[i * 3 + 2] = Math.round(255 * (1 - y) * (1 - k));
  }
  return rgb;
}

function extractSmaskAlpha(
  objects: Map<number, PdfObjectEntry>,
  smaskObjNum: number,
  expectedWidth: number,
  expectedHeight: number,
): Uint8Array | null {
  const smask = objects.get(smaskObjNum);
  if (!smask?.streamBytes) return null;
  const w = parseIntField(smask.dict, "Width");
  const h = parseIntField(smask.dict, "Height");
  if (w !== expectedWidth || h !== expectedHeight) return null;
  const filters = parseFilters(smask.dict);
  let bytes: Uint8Array = smask.streamBytes;
  if (filters.length === 1 && filters[0] === "FlateDecode") {
    try {
      bytes = inflateSync(bytes);
    } catch {
      return null;
    }
  } else if (filters.length > 0) {
    return null;
  }
  return bytes.length === expectedWidth * expectedHeight ? bytes : null;
}

function mergeRgbWithAlpha(rgb: Uint8Array, alpha: Uint8Array, pixelCount: number): Uint8Array {
  const rgba = new Uint8Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    rgba[i * 4] = rgb[i * 3];
    rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2];
    rgba[i * 4 + 3] = alpha[i];
  }
  return rgba;
}

function mergeGrayWithAlpha(gray: Uint8Array, alpha: Uint8Array, pixelCount: number): Uint8Array {
  const ga = new Uint8Array(pixelCount * 2);
  for (let i = 0; i < pixelCount; i += 1) {
    ga[i * 2] = gray[i];
    ga[i * 2 + 1] = alpha[i];
  }
  return ga;
}

/**
 * PDF バイナリから埋め込み画像（`/Subtype /Image`）を抽出し、JPEG または PNG バイナリ配列として返す。
 * `/SMask` 参照されている透過マスクは単独画像から除外し、本体画像へアルファ合成する。
 */
export function extractImagesFromPdf(
  pdfBytes: Uint8Array,
  {
    minDimension = DEFAULT_MIN_DIMENSION,
    maxImages = DEFAULT_MAX_IMAGES,
    maxImageBytes = DEFAULT_MAX_EXTRACTED_IMAGE_BYTES,
  }: ExtractPdfImagesOptions = {},
): ExtractedPdfImage[] {
  const objects = parsePdfObjects(pdfBytes);

  const smaskRefs = new Set<number>();
  for (const entry of objects.values()) {
    if (!/\/Subtype\s*\/Image\b/.test(entry.dict)) continue;
    const smaskMatch = entry.dict.match(/\/SMask\s+(\d+)\s+\d+\s+R/);
    if (smaskMatch) smaskRefs.add(Number(smaskMatch[1]));
  }

  const results: ExtractedPdfImage[] = [];
  for (const entry of objects.values()) {
    if (results.length >= maxImages) break;
    if (!entry.streamBytes || smaskRefs.has(entry.objNum)) continue;
    if (!/\/Subtype\s*\/Image\b/.test(entry.dict)) continue;

    const width = parseIntField(entry.dict, "Width");
    const height = parseIntField(entry.dict, "Height");
    if (!width || !height || width < minDimension || height < minDimension) continue;

    const filters = parseFilters(entry.dict);

    // JPEG (/DCTDecode) または Flate + DCTDecode
    if (
      (filters.length === 1 && filters[0] === "DCTDecode") ||
      (filters.length === 2 && filters[0] === "FlateDecode" && filters[1] === "DCTDecode")
    ) {
      try {
        const jpegBytes =
          filters[0] === "FlateDecode" ? new Uint8Array(inflateSync(entry.streamBytes)) : entry.streamBytes;
        if (jpegBytes.byteLength > 0 && jpegBytes.byteLength <= maxImageBytes) {
          results.push({
            index: results.length + 1,
            width,
            height,
            mediaType: IMAGE_MIME_JPEG,
            ext: ".jpg",
            bytes: jpegBytes,
          });
        }
      } catch {
        // デコード不能な画像はスキップ
      }
      continue;
    }

    // FlateDecode または無圧縮 raw ピクセル -> PNG エンコード
    if (filters.length === 0 || (filters.length === 1 && filters[0] === "FlateDecode")) {
      const bpc = parseIntField(entry.dict, "BitsPerComponent") ?? 8;
      if (bpc !== 8) continue;

      let raw: Uint8Array;
      try {
        raw = filters.length === 1 ? new Uint8Array(inflateSync(entry.streamBytes)) : entry.streamBytes;
      } catch {
        continue;
      }

      const pixelCount = width * height;
      const bytesPerPixel = raw.length / pixelCount;
      if (bytesPerPixel !== 1 && bytesPerPixel !== 3 && bytesPerPixel !== 4) continue;

      const smaskMatch = entry.dict.match(/\/SMask\s+(\d+)\s+\d+\s+R/);
      const alpha = smaskMatch ? extractSmaskAlpha(objects, Number(smaskMatch[1]), width, height) : null;

      let pngBytes: Uint8Array;
      if (bytesPerPixel === 1) {
        pngBytes = alpha
          ? encodePng(width, height, 4, 2, mergeGrayWithAlpha(raw, alpha, pixelCount))
          : encodePng(width, height, 0, 1, raw);
      } else {
        const rgb = bytesPerPixel === 4 ? decodeCmykToRgb(raw, pixelCount) : raw;
        pngBytes = alpha
          ? encodePng(width, height, 6, 4, mergeRgbWithAlpha(rgb, alpha, pixelCount))
          : encodePng(width, height, 2, 3, rgb);
      }

      if (pngBytes.byteLength > 0 && pngBytes.byteLength <= maxImageBytes) {
        results.push({
          index: results.length + 1,
          width,
          height,
          mediaType: IMAGE_MIME_PNG,
          ext: ".png",
          bytes: pngBytes,
        });
      }
    }
  }

  return results;
}
