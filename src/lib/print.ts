// 일기 제본(/print) API 클라이언트.
//
// 백엔드는 Vercel Python 함수(api/print/*.py)다. PDF 렌더러가 reportlab이라
// Supabase Edge Function(Deno)에서 돌릴 수 없어서 이쪽만 Python으로 간다.
//
// 가격 계산을 여기 두지 않고 매번 /api/print/quote 를 부르는 건 의도적이다.
// 같은 계산이 TS와 Python 두 벌로 있으면 언젠가 어긋나고, 어긋나면
// 견적 금액과 실제 인쇄물이 달라진다.

import type { ShopOrder, ShopOrderItem } from '@/lib/shop';

export interface PrintSession {
  token: string;
  username: string;
  name: string;
  /** 서버가 관리자임을 확인하는 서명 표. 결제 링크를 만들 때 쓴다(옛 로그인엔 없다). */
  adminTicket?: string | null;
}

export interface MonthCount {
  ym: string;      // '2026-03'
  count: number;
}

export interface Volume {
  volume: number;
  from: string;
  to: string;
  months: string[];
  diaries: number;      // 실제 일기 편수
  blanks: number;       // 판형 제약(짝수·최소 50p)을 맞추려고 들어간 빈 페이지
  pages: number;        // 인쇄 페이지 수 = diaries + blanks. 가격은 이 값으로 매긴다
  price: number | null;
}

/** 제작 업체. 페이지 규칙과 단가가 업체마다 다르다. */
export type Vendor = 'ddukddak' | 'sweetbook';

export interface PriceBand {
  from: number;
  to: number;
  price: number;
}

export interface VendorInfo {
  vendor: Vendor;
  label: string;
  spec: string | null;      // 스위트북 판형 코드 (뚝딱샵은 null)
  pageMin: number;
  pageMax: number;
  pageIncrement: number;    // 1이면 페이지 수 제약 없음
  minDiaries: number;
  frontPages: number;       // 맨 앞 간지 (1장 = 2면)
  naturalMin: number;       // 백지를 안 덧대고 찍을 수 있는 최소 편수
  shippingFee: number;
  trimWidthMm: number;    // 재단 크기. 인쇄 캔버스는 여기에 도련 3mm 를 더한다
  trimHeightMm: number;
  trimLabel: string;      // '신국판 152×225' 처럼 화면에 그대로 쓴다

  /** 가격 모델. 업체마다 다르다 — 둘 중 하나의 필드 묶음만 채워진다. */
  pricing: 'bands' | 'blocks';
  bands?: PriceBand[];        // pricing='bands' (뚝딱샵)
  basePrice?: number;         // pricing='blocks' (스위트북) — 1권째 기본료, VAT 포함
  extraBasePrice?: number;    // 2권째부터의 기본료
  blockPages?: number;        // 추가 단위 (10p)
  blockPrice?: number;        // 추가 단위당 가격, VAT 포함
}

/** 업체 카드에 쓸 한 줄 요약. 모델이 둘이라 분기가 필요하다. */
export function vendorPriceSummary(v: VendorInfo): string {
  if (v.pricing === 'blocks' && v.basePrice != null) {
    return `${v.basePrice.toLocaleString('ko-KR')}원 + ${v.blockPages}p당 `
      + `${(v.blockPrice ?? 0).toLocaleString('ko-KR')}원`;
  }
  const from = v.bands?.[0]?.price ?? 0;
  return `${from.toLocaleString('ko-KR')}원부터`;
}

/** 자동 분권 방식. 가격이 구간제라 균등이 최저가보다 비쌀 수 있다. */
export type SplitMode = 'cheapest' | 'balanced';

/** 두 분권 방식을 나란히 비교하기 위한 요약 (quote 응답에 함께 실려 온다) */
export interface SplitOption {
  mode: SplitMode;
  printable: boolean;
  reason?: string;
  volumeCount: number;
  totalPages: number;
  productTotal: number;
  grandTotal: number;
  pages: number[];
}

export interface Quote {
  printable: boolean;
  reason?: string;
  /** 편수가 최소에 모자라 뒤에 백지를 덧대야 하는 상태. 채울지는 사용자가 고른다. */
  needsPadding: boolean;
  padPages: number;         // 덧댈 백지 면 수
  padSheets: number;        // 그 면 수를 종이 장수로 (2면 = 1장)
  vendor: VendorInfo;
  mode?: SplitMode;
  options?: SplitOption[];
  totalDiaries: number;
  totalPages: number;
  volumes: Volume[];
  productTotal: number;
  shippingFee: number;
  grandTotal: number;
  warnings: string[];
}

/** 비밀글(isSecret) 현황. 판별이 안 되면 제외 옵션 자체를 막아야 한다. */
export interface SecretInfo {
  detectable: boolean;
  field: string | null;
  count: number;      // 확실한 비밀글 수
  unknown: number;    // 판별 불가(필드 없음) — 제외 시 같이 빠진다
  observedFields: string[];   // 서버 응답이 바뀌었을 때 원인 추적용 (값은 안 옴)
}

export interface SkippedEntry {
  id: number | null;
  date: string | null;
  traffic: string | null;
}

export interface DiaryStats {
  username: string;
  /** 견적 기준일(YYYY-MM-DD) — 이날까지 쓴 일기만 셌다. null 이면 지금까지 전부 */
  until?: string | null;
  total: number;
  renderable: number;
  skipped: SkippedEntry[];
  skippedCount: number;
  firstDate: string | null;
  lastDate: string | null;
  monthly: MonthCount[];
  /** 비밀글을 뺀 월별 집계. 토글할 때 일기를 재조회하지 않으려고 같이 받는다. */
  /** 작성자 실제 이름 (diary 응답의 name). 표지에 들어간다. */
  name: string;
  monthlyPublic: MonthCount[] | null;
  secret: SecretInfo;
  vendors: VendorInfo[];
  quote: Quote;
}

/** 스위트북에 만들어진 책 한 권 (generate 응답에 실려 온다) */
export interface SweetbookBook {
  bookUid: string;
  spec: string;
  env: 'sandbox' | 'live';
  title: string;
  externalRef: string;
}

/** 표지 PDF. 업체마다 형태가 다르다 — 스위트북은 펼침면 1장, 뚝딱샵은 앞/뒤 낱장 2장. */
export interface CoverFile {
  name: string;
  url: string;
  bytes: number;
  layout: 'spread' | 'pages';
  widthMm: number;
  heightMm: number;
  spineWidthMm: number | null;
  spineText: string | null;
}

export interface ShippingInput {
  recipientName: string;
  recipientPhone: string;
  postalCode: string;
  address1: string;
  address2?: string;
  memo?: string;
}

/** 스위트북 충전금 차감 예정액. 우리 판매가와는 별개다(원가). */
export interface SweetbookEstimate {
  env: 'sandbox' | 'live';
  productAmount: number;
  shippingFee: number;
  boxCount: number;
  packagingFee: number;
  totalAmount: number;
  paidCreditAmount: number;
  creditBalance: number;
  creditSufficient: boolean;
}

export interface PlacedOrder {
  ok: true;
  env: 'sandbox' | 'live';
  orderRef: string;     // 우리 주문번호. 알림톡·CS 에서 쓰는 값이다
  saved: boolean;       // 주문 내역을 DB 에 남겼는지 (실패해도 주문 자체는 성립한다)
  order: { orderUid: string; orderStatus: string; orderStatusDisplay: string; totalAmount: number };
  payment: { orderId: string; method: string | null; approvedAt: string | null;
             receiptUrl: string | null; totalAmount: number };
}

/**
 * 스위트북에 올리지 않고 우리 버킷에 보관해 둔 PDF (generate hold=True).
 * 결제 링크로 고객이 결제하면 서버가 이걸로 스위트북 책을 만든다.
 */
export interface HeldPdf {
  path: string;
  coverPath: string;
  pages: number;
  spec: string;
  title: string;
  ref: string;
}

export interface GeneratedFile {
  name: string;
  url: string;
  vendor?: Vendor;
  pages: number;
  blanks?: number;      // 업체 페이지 규칙을 맞추려고 채운 빈 페이지
  cover?: CoverFile;    // 표지 PDF — 업체 무관하게 항상 만들어진다
  book?: SweetbookBook; // 바로 올린 경우(고객 직접 주문). 이미 FINALIZED 상태다
  held?: HeldPdf;       // 보관만 한 경우(관리자 → 결제 링크)
  bytes: number;
  skipped: { id: number | null; date: string | null; reason: string }[];
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/print/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    // Python 함수가 죽으면 Vercel이 HTML 에러 페이지를 준다 — JSON이 아니다.
    throw new Error(`서버 응답을 읽지 못했습니다 (HTTP ${res.status})`);
  }

  if (!res.ok) {
    const message = (data as { error?: string })?.error;
    throw new Error(message || `요청이 실패했습니다 (HTTP ${res.status})`);
  }
  return data as T;
}

export function login(username: string, password: string) {
  return post<PrintSession>('login', { username, password });
}

export function fetchStats(
  token: string, username: string, mode?: SplitMode, vendor?: Vendor, until?: string,
) {
  return post<DiaryStats>('stats', { token, username, mode, vendor, until: until || undefined });
}

/** 인쇄 구간·분책 경계·분권 방식이 바뀔 때 견적만 다시 계산한다(일기 재조회 없음). */
export function requote(
  monthly: MonthCount[], from: string, to: string,
  splits?: string[], mode?: SplitMode, vendor?: Vendor,
  allowPadding?: boolean,
) {
  return post<Quote>('quote', { monthly, from, to, splits, mode, vendor, allowPadding });
}

export const SPLIT_MODE_LABEL: Record<SplitMode, string> = {
  cheapest: '최저가',
  balanced: '균등',
};

/** 한 번에 한 권씩 만든다. 여러 권이면 화면이 순서대로 호출한다. */
export function generateVolume(
  token: string, username: string, from: string, to: string,
  includeSecret = true, vendor?: Vendor,
  opts?: { volume?: number; volumeCount?: number; name?: string; hold?: boolean; until?: string | null },
) {
  return post<GeneratedFile>('generate', {
    token, username, from, to, includeSecret, vendor, ...opts,
  });
}

/** 스위트북 충전금 차감 예정액. 결제창을 띄우기 전에 보여준다. */
export function estimateOrder(bookUids: string[]) {
  return post<SweetbookEstimate>('order', { action: 'estimate', bookUids });
}

/**
 * 주문과 함께 저장할 맥락.
 *
 * 스위트북 웹훅은 orderUid 만 알려 주므로, 이 값들을 남겨 두지 않으면
 * 나중에 "이게 누구 주문인지" 를 되짚을 수 없어 알림톡을 보낼 수 없다.
 */
export interface OrderContext {
  username: string;
  name?: string;
  vendor: Vendor;
  includeSecret: boolean;
  volumes: {
    volume: number; from: string; to: string; pages: number; price: number | null;
    // 묶음 주문일 때 권마다 누구 책인지 (printBundle.ts)
    username?: string; name?: string; includeSecret?: boolean; bookUid?: string;
  }[];
  productAmount: number;
  shippingFee: number;
  totalAmount: number;
  /** 여러 사용자의 책을 한 주문으로 넣은 경우 */
  bundle?: boolean;
}

/** 결제 승인 → 제작 주문. 순서가 바뀌면 안 된다(order.py 주석 참고). */
export function placeOrder(params: {
  bookUids: string[]; shipping: ShippingInput; context: OrderContext;
  // Sandbox 에서는 결제를 받지 않는다(order.py 가 서버에서도 막는다)
  paymentKey?: string; orderId?: string; amount?: number;
}) {
  return post<PlacedOrder>('order', { action: 'place', ...params });
}

const SESSION_KEY = 'print_session';
/** 관리자 로그인 유지 시간 — 서버의 관리자 표(ADMIN_TTL 12시간)와 같다. */
export const SESSION_KEEP_MS = 12 * 60 * 60 * 1000;

// 탭마다 따로인 sessionStorage 에 두면 새 탭·새로고침·텔레그램 링크로 열 때마다 다시 로그인해야 했다.
// localStorage 에 저장 시각과 함께 두고 12시간이 지나면 버린다.
export function loadSession(now = Date.now()): PrintSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY) ?? sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const { savedAt, ...s } = JSON.parse(raw) as PrintSession & { savedAt?: number };
    if (typeof savedAt !== 'number' || now - savedAt > SESSION_KEEP_MS) {
      localStorage.removeItem(SESSION_KEY);
      return null;
    }
    return s as PrintSession;
  } catch {
    return null;
  }
}

export function saveSession(session: PrintSession | null, now = Date.now()) {
  try {
    sessionStorage.removeItem(SESSION_KEY);   // 예전 저장 위치
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify({ ...session, savedAt: now }));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // 시크릿 창 등에서 저장소가 막혀 있어도 화면은 계속 동작해야 한다.
  }
}

export function formatWon(n: number) {
  return `${n.toLocaleString('ko-KR')}원`;
}

/** '2026-03' -> '2026년 3월' */
export function formatYm(ym: string) {
  const [y, m] = ym.split('-');
  return `${y}년 ${Number(m)}월`;
}

// ── 결제 링크 ─────────────────────────────────────────
// 관리자가 만든 PDF 를 고객에게 링크로 보내, 고객이 배송지 입력·결제·주문을 한다.
// 결제 전에는 스위트북에 아무것도 보내지 않는다(api/print/paylink.py 머리말).

export interface PayLinkPerson {
  username: string;
  name: string;
  includeSecret: boolean;
  /** 견적 기준일 — 고객 화면에 '이날까지 쓴 일기로 만든 책' 으로 보인다 */
  until?: string | null;
  volumes: { volume: number; from: string; to: string; pages: number; blanks: number; held: HeldPdf }[];
}

export interface CreatedPayLink {
  token: string;
  orderRef: string;
  env: 'sandbox' | 'live';
  totalAmount: number;
  expiresAt: number;      // epoch 초
  people: string[];
  books: number;
}

export function createPayLink(adminTicket: string, people: PayLinkPerson[]) {
  return post<CreatedPayLink>('paylink', { action: 'create', adminTicket, people });
}

export interface PayLinkView {
  orderRef: string;
  people: {
    name: string;
    includeSecret: boolean;
    until?: string | null;
    volumes: { volume: number; from: string; to: string; pages: number; blanks: number; price: number | null }[];
  }[];
  productAmount: number;
  shippingFee: number;
  totalAmount: number;
  expiresAt: number;
  createdAt: number;
  env: 'sandbox' | 'live';
  paymentEnabled: boolean;
  paid: boolean;
  orderStatus?: string;
}

export function viewPayLink(t: string) {
  return post<PayLinkView>('paylink', { action: 'view', t });
}

export interface PayLinkOrderResult {
  ok: true;
  orderRef: string;
  saved: boolean;
  paid: boolean;
  people: PayLinkView['people'];
  totalAmount: number;
  receiptUrl: string | null;
}

export function placePayLink(params: {
  t: string; shipping: ShippingInput;
  paymentKey?: string; orderId?: string; amount?: number;
}) {
  return post<PayLinkOrderResult>('paylink', { action: 'place', ...params });
}

/** 고객에게 보낼 주소 */
export function payLinkUrl(token: string, origin = window.location.origin) {
  return `${origin}/shop/print/pay?t=${encodeURIComponent(token)}`;
}

// ── 결제 링크 주문 세 단계 (관리자) ─────────────────────
// 결제요청 → 결제완료(제작대기) → 제작요청완료. 직원이 [제작 요청](스위트북에 책 올리기) →
// 충전금 확인·충전 → [주문 넣기] 를 직접 한다(api/print/paylink.py 머리말).

export type PayStage = 'requested' | 'waiting' | 'done';

export interface PayLinkOrder {
  orderRef: string;
  /** PAYMENT_REQUESTED · AWAITING_PRODUCTION · BOOKS_READY · (주문 뒤) 스위트북 상태 */
  status: string;
  names: string;
  books: number;
  pages: (number | null)[];
  /** 고객 결제액(마진 포함 판매가) */
  totalAmount: number;
  /** 스위트북 원가 — 주문 뒤 기록값 */
  vendorCost: number | null;
  margin: number | null;
  recipientName: string;
  recipientPhone: string;
  createdAt: string | null;
  paidAt: string | null;
  trackingCarrier: string | null;
  trackingNumber: string | null;
  /** 책을 올리기 전 원가(스위트북 판형 단가로 계산한 충전금 차감액) */
  estimatedCost?: number | null;
  /** BOOKS_READY 일 때 스위트북 견적 */
  creditNeeded?: number | null;
  creditBalance?: number | null;
  creditSufficient?: boolean;
}

export interface PayLinkStages {
  env: 'sandbox' | 'live';
  creditBalance: number | null;
  requested: PayLinkOrder[];
  waiting: PayLinkOrder[];
  done: PayLinkOrder[];
}

export function listPayLinkStages(adminTicket: string) {
  return post<PayLinkStages>('paylink', { action: 'stages', adminTicket });
}

export function relinkPayLink(adminTicket: string, orderRef: string) {
  return post<{ token: string; orderRef: string; expiresAt: number }>('paylink', { action: 'relink', adminTicket, orderRef });
}

export function cancelPayLink(adminTicket: string, orderRef: string) {
  return post<{ ok: true }>('paylink', { action: 'cancel', adminTicket, orderRef });
}

/**
 * [결제완료 처리] — 카드가 아닌 결제(세금계산서·계좌이체 등)를 직원이 확인하고 결제완료(제작대기)로 넘긴다.
 * 배송지는 직원이 넣는다. notify=false 면 고객 알림톡을 보내지 않는다(직원 텔레그램은 간다).
 */
export function markPayLinkPaid(
  adminTicket: string, orderRef: string, shipping: ShippingInput,
  opts: { method?: string; note?: string; notify?: boolean } = {},
) {
  return post<{ ok: true; orderRef: string; alimtalk: boolean }>('paylink', {
    action: 'markpaid', adminTicket, orderRef, shipping, ...opts,
  });
}

/** 제작 요청 확인 창 — 배송지·결제 내역·권 구성 + 스위트북 충전금(책을 올렸으면 원가) */
export interface ProductionDetail extends PayLinkOrder {
  postalCode: string;
  address1: string;
  address2: string;
  memo: string;
  productAmount: number;
  shippingFee: number;
  volumes: { name: string; volume: number | null; from: string | null; to: string | null; pages: number | null; price: number | null }[];
  env: 'sandbox' | 'live';
  /** 스위트북 충전금 — env 는 스위트북 키의 환경('live' | 'test'). 조회 실패면 null */
  credit: { balance: number | null; env: string | null; error?: string | null } | null;
}

export function getProductionDetail(adminTicket: string, orderRef: string) {
  return post<ProductionDetail>('paylink', { action: 'detail', adminTicket, orderRef });
}

/** [제작 주문 넣기] — 책 올리기 + 주문 한 번에. 충전금에서 원가가 바로 빠진다. 모자라면 오류(402, 책은 올려 둠) */
export function produceOrder(adminTicket: string, orderRef: string) {
  return post<{ ok: true; orderRef: string; saved: boolean; cost?: number | null }>('paylink', { action: 'produce', adminTicket, orderRef });
}

/** [제작 요청] — 보관 PDF 를 스위트북에 올리고 원가·잔액을 받는다 */
export function prepareProduction(adminTicket: string, orderRef: string) {
  return post<{ ok: true; orderRef: string; creditNeeded?: number | null; creditBalance?: number | null; creditSufficient?: boolean }>(
    'paylink', { action: 'prepare', adminTicket, orderRef },
  );
}

/** [주문 넣기] — 충전금에서 원가가 빠진다. 모자라면 오류(402) */
export function submitProduction(adminTicket: string, orderRef: string) {
  return post<{ ok: true; orderRef: string; saved: boolean }>('paylink', { action: 'submit', adminTicket, orderRef });
}

/** 관리자 목록에 보일 단계 이름 */
export function payStageLabel(status: string): string {
  switch (status) {
    case 'PAYMENT_REQUESTED': return '결제 대기';
    case 'AWAITING_PRODUCTION': return '제작 요청 전';
    case 'BOOKS_READY': return '책 올림 · 주문 전';
    case 'PAID': return '주문 접수';
    case 'CONFIRMED': return '제작 확정';
    case 'IN_PRODUCTION': return '제작 중';
    case 'PRODUCTION_COMPLETE': return '제작 완료';
    case 'SHIPPED': return '배송 중';
    case 'DELIVERED': return '배송 완료';
    case 'CANCELLED': return '취소';
    default: return status || '-';
  }
}

// ── /shop 주문조회 ─────────────────────────────────────
// 일기책 주문은 shop_orders 가 아니라 print_orders 에 있다. /shop/lookup 이 함께 보여 준다.
// 모양은 shop 주문(lookupMyOrders)과 같다 — 화면이 한 목록으로 그린다.
export async function lookupPrintOrders(name: string, phone: string): Promise<{ order: ShopOrder; items: ShopOrderItem[] }[]> {
  try {
    const d = await post<{ orders?: { order: ShopOrder; items: ShopOrderItem[] }[] }>('paylink', { action: 'lookup', name, phone });
    return Array.isArray(d?.orders) ? d.orders : [];
  } catch {
    return [];
  }
}
