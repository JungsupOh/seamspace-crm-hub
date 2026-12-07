// CRM-031 회귀: 견적서 PDF 가 send-email-authed 첨부 상한을 넘지 않아야 한다.
// 원인이었던 것: jsPDF 에 압축 설정이 없어 PNG 픽셀이 무압축으로 들어가
// A4 한 장(html2canvas scale 2 = 1588×2246)이 약 10MB → base64 약 13.6MB 가 됐다.
import { describe, it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import { jsPDF } from 'jspdf';
import { QUOTE_PDF_DOC_OPTIONS, QUOTE_PDF_IMAGE_COMPRESSION } from '@/lib/generateQuotePdf';
import { MAX_ATTACHMENT_BYTES, MAX_TOTAL_BYTES } from '../../supabase/functions/send-email-authed/logic';

// ── 최소 PNG 인코더 (RGB 8bit, 필터 없음) ──
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

// 견적서와 비슷한 페이지: 대부분 흰 바탕에 글자 줄 + 회색 표 머리
function fakeQuotePage(): string {
  const W = 1588, H = 2246;
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    const row = y * (W * 3 + 1); // 각 줄 첫 바이트 0 = 필터 없음
    for (let x = 0; x < W; x++) {
      const text = y % 30 < 14 && ((x * 7 + y * 13) % 11) < 4;
      const header = y > 600 && y < 640;
      raw.fill(text ? 20 : header ? 240 : 255, row + 1 + x * 3, row + 4 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8bit, RGB
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
  return 'data:image/png;base64,' + png.toString('base64');
}

const PAGE = fakeQuotePage();

function pdfBase64Length(docOptions: object, compression?: 'FAST'): number {
  const pdf = new jsPDF(docOptions);
  pdf.addImage(PAGE, 'PNG', 0, 0, 210, 297, undefined, compression);
  return Buffer.from(pdf.output('arraybuffer')).toString('base64').length;
}

describe('견적서 PDF 용량 (CRM-031)', () => {
  const current = pdfBase64Length(QUOTE_PDF_DOC_OPTIONS, QUOTE_PDF_IMAGE_COMPRESSION);

  it('운영 설정으로 만든 견적서는 첨부 상한보다 훨씬 작다', () => {
    expect(current).toBeLessThan(MAX_ATTACHMENT_BYTES / 10);
  });

  it('일괄 발송 상한(12MB) 안에 견적서 10장이 들어간다', () => {
    expect(current * 10).toBeLessThan(MAX_TOTAL_BYTES);
  });

  it('(원인 재현) 옛 설정(압축 없음)이면 그때 상한(9MB, base64 기준)을 넘었다', () => {
    const LIMIT_AT_INCIDENT = 9 * 1024 * 1024; // 2026-12-06 에 15MB(원본)로 올리기 전 값
    const old = pdfBase64Length({ orientation: 'portrait', unit: 'mm', format: 'a4' }, undefined);
    expect(old).toBeGreaterThan(LIMIT_AT_INCIDENT);
  });
});
