import { deflateSync } from "node:zlib";
import { expect, test } from "vitest";
import { IMAGE_MIME_JPEG, IMAGE_MIME_PNG } from "../const.ts";
import { extractImagesFromPdf } from "./pdf-images.ts";

function buildPdfWithObjects(objects: Array<{ num: number; dict: string; stream?: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  for (const obj of objects) {
    if (obj.stream) {
      parts.push(
        Buffer.from(`${obj.num} 0 obj\n<< ${obj.dict} /Length ${obj.stream.byteLength} >>\nstream\n`, "latin1"),
      );
      parts.push(obj.stream);
      parts.push(Buffer.from("\nendstream\nendobj\n", "latin1"));
    } else {
      parts.push(Buffer.from(`${obj.num} 0 obj\n${obj.dict}\nendobj\n`, "latin1"));
    }
  }
  parts.push(Buffer.from("%%EOF\n", "latin1"));
  return Buffer.concat(parts);
}

test("extractImagesFromPdf は DCTDecode (JPEG) と FlateDecode+SMask (PNG) を抽出し SMask 単体と極小画像を除外する", () => {
  const fakeJpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

  // 100x100 RGB + 100x100 Alpha SMask
  const width = 100;
  const height = 100;
  const rgbRaw = new Uint8Array(width * height * 3).fill(128);
  const alphaRaw = new Uint8Array(width * height).fill(200);
  const rgbCompressed = deflateSync(rgbRaw);
  const alphaCompressed = deflateSync(alphaRaw);

  // 16x16 極小アイコン（minDimension=80 未満なのでスキップされるはず）
  const tinyRaw = deflateSync(new Uint8Array(16 * 16 * 3).fill(255));

  const pdf = buildPdfWithObjects([
    {
      num: 5,
      dict: "/Type /XObject /Subtype /Image /Width 120 /Height 90 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
      stream: fakeJpeg,
    },
    {
      num: 11,
      dict: `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /SMask 12 0 R /BitsPerComponent 8 /Filter /FlateDecode`,
      stream: rgbCompressed,
    },
    {
      num: 12,
      dict: `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
      stream: alphaCompressed,
    },
    {
      num: 13,
      dict: "/Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode",
      stream: tinyRaw,
    },
  ]);

  const images = extractImagesFromPdf(pdf);
  expect(images).toHaveLength(2);

  expect(images[0].index).toBe(1);
  expect(images[0].mediaType).toBe(IMAGE_MIME_JPEG);
  expect(images[0].ext).toBe(".jpg");
  expect(images[0].width).toBe(120);
  expect(images[0].height).toBe(90);
  expect(Buffer.from(images[0].bytes)).toEqual(Buffer.from(fakeJpeg));

  expect(images[1].index).toBe(2);
  expect(images[1].mediaType).toBe(IMAGE_MIME_PNG);
  expect(images[1].ext).toBe(".png");
  expect(images[1].width).toBe(100);
  expect(images[1].height).toBe(100);
  // PNG シグネチャと IHDR の colorType=6 (RGBA) を確認
  expect(Array.from(images[1].bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(images[1].bytes[25]).toBe(6);
});

test("extractImagesFromPdf は maxImages 上限を超えた画像を切り捨てる", () => {
  const fakeJpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const pdf = buildPdfWithObjects([
    {
      num: 1,
      dict: "/Type /XObject /Subtype /Image /Width 100 /Height 100 /Filter /DCTDecode",
      stream: fakeJpeg,
    },
    {
      num: 2,
      dict: "/Type /XObject /Subtype /Image /Width 100 /Height 100 /Filter /DCTDecode",
      stream: fakeJpeg,
    },
    {
      num: 3,
      dict: "/Type /XObject /Subtype /Image /Width 100 /Height 100 /Filter /DCTDecode",
      stream: fakeJpeg,
    },
  ]);

  const images = extractImagesFromPdf(pdf, { maxImages: 2 });
  expect(images).toHaveLength(2);
  expect(images.map((i) => i.index)).toEqual([1, 2]);
});
