// /print 묶음 — 여러 사용자의 책을 결제 링크 하나(배송지 하나·주문 한 건)로 보낸다.
//
// 관리자는 결제하지 않는다. 사용자별로 PDF 를 만들어 바구니에 담고, 결제 링크를 만들어
// 고객에게 보낸다. 고객이 배송지를 넣고 결제하면 그때 서버가 스위트북에 책을 올리고 주문한다.
// **결제 전에는 스위트북에 아무것도 없다** — PDF 는 우리 버킷에 보관만 된다(HeldPdf).
//
// **localStorage 에 둔다.** 여러 명을 차례로 조회·생성하는 데 시간이 걸리고, 그사이 새로고침이나
// 로그인 만료가 나도 이미 만든 PDF 를 잃으면 안 된다.
//
// 화면에 보이는 금액은 사용자별 견적(/api/print/quote)을 더한 값이다. 링크에 서명되는 금액은
// 서버가 페이지 수로 다시 매긴다(api/print/_lib/paylink.py) — 같은 price_for 라 같다.

import type { GeneratedFile, HeldPdf, PayLinkPerson, Quote } from './print';

export interface BundleVolume {
  volume: number;
  from: string;
  to: string;
  pages: number;
  blanks: number;
  price: number | null;
  held: HeldPdf;
}

export interface BundleItem {
  username: string;
  name: string;
  includeSecret: boolean;
  volumes: BundleVolume[];
  productTotal: number;
  /** 이 사용자만 따로 보냈다면 붙었을 배송비 — 묶음 절감액 계산에 쓴다 */
  shippingFee: number;
  addedAt: string;
}

export const BUNDLE_KEY = 'print_bundle';

function isItem(x: unknown): x is BundleItem {
  const o = x as BundleItem;
  // 옛 바구니(스위트북 책 번호를 담던 모양)는 held 가 없어 버린다 — 링크로 보낼 수 없다.
  return !!o && typeof o.username === 'string' && Array.isArray(o.volumes) && o.volumes.length > 0
    && o.volumes.every(v => !!v && !!v.held && typeof v.held.path === 'string' && v.held.path.length > 0)
    && typeof o.productTotal === 'number';
}

function readList<T>(key: string, ok: (x: unknown) => x is T): T[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(ok) : [];
  } catch {
    return [];
  }
}

function writeList(key: string, items: unknown[]) {
  try {
    if (items.length) localStorage.setItem(key, JSON.stringify(items));
    else localStorage.removeItem(key);
  } catch {
    // 저장소가 막혀 있어도 이번 화면에서는 계속 쓸 수 있어야 한다.
  }
}

/** 저장값이 깨져 있으면 빈 바구니로 본다 — 화면이 터지는 것보다 낫다. */
export function loadBundle(): BundleItem[] {
  return readList(BUNDLE_KEY, isItem);
}

export function saveBundle(items: BundleItem[]) {
  writeList(BUNDLE_KEY, items);
}

/**
 * 방금 만든 PDF 로 바구니 항목을 만든다.
 * 한 권이라도 보관 정보가 없으면 null — 링크로 보낼 수 없는 항목을 담지 않는다.
 */
export function makeBundleItem(params: {
  username: string; name: string; includeSecret: boolean;
  quote: Quote; files: GeneratedFile[];
}): BundleItem | null {
  const { quote, files } = params;
  if (!files.length || files.length !== quote.volumes.length) return null;
  const volumes: BundleVolume[] = [];
  for (let i = 0; i < files.length; i++) {
    const held = files[i].held;
    if (!held?.path) return null;
    const v = quote.volumes[i];
    volumes.push({
      volume: v.volume, from: v.from, to: v.to, pages: files[i].pages,
      blanks: files[i].blanks ?? v.blanks ?? 0, price: v.price, held,
    });
  }
  return {
    username: params.username,
    name: params.name || params.username,
    includeSecret: params.includeSecret,
    volumes,
    productTotal: quote.productTotal,
    shippingFee: quote.shippingFee,
    addedAt: new Date().toISOString(),
  };
}

/**
 * 바구니에 담는다. 같은 아이디가 이미 있으면 새 PDF 로 바꾼다 — 같은 사람 책이
 * 두 벌 주문되는 것보다, 다시 만든 쪽이 최신이라고 보는 게 맞다.
 */
export function addToBundle(items: BundleItem[], item: BundleItem): { items: BundleItem[]; replaced: boolean } {
  const others = items.filter(i => i.username !== item.username);
  return { items: [...others, item], replaced: others.length !== items.length };
}

export function removeFromBundle(items: BundleItem[], username: string): BundleItem[] {
  return items.filter(i => i.username !== username);
}

export interface BundleTotals {
  people: number;
  books: number;
  pages: number;
  productTotal: number;
  /** 묶음 배송비 — 한 번만 붙는다 */
  shippingFee: number;
  grandTotal: number;
  /** 사람마다 따로 보냈을 때보다 덜 내는 배송비 */
  shippingSaved: number;
}

export function bundleTotals(items: BundleItem[]): BundleTotals {
  const productTotal = items.reduce((s, i) => s + i.productTotal, 0);
  // 업체 배송비는 박스 단위이고 A5 는 150권이 한 박스라 묶음도 한 번이다.
  const shippingFee = items.length ? Math.max(...items.map(i => i.shippingFee)) : 0;
  const separate = items.reduce((s, i) => s + i.shippingFee, 0);
  return {
    people: items.length,
    books: items.reduce((s, i) => s + i.volumes.length, 0),
    pages: items.reduce((s, i) => s + i.volumes.reduce((p, v) => p + v.pages, 0), 0),
    productTotal,
    shippingFee,
    grandTotal: productTotal + shippingFee,
    shippingSaved: separate - shippingFee,
  };
}

/** 결제 링크 생성 요청에 실을 값. 가격은 보내지 않는다 — 서버가 다시 매긴다. */
export function payLinkPeople(items: BundleItem[]): PayLinkPerson[] {
  return items.map(i => ({
    username: i.username,
    name: i.name,
    includeSecret: i.includeSecret,
    volumes: i.volumes.map(v => ({
      volume: v.volume, from: v.from, to: v.to, pages: v.pages, blanks: v.blanks, held: v.held,
    })),
  }));
}

// ── 보낸 결제 링크 ─────────────────────────────────────
// 링크를 만든 뒤 대화창을 닫아도 다시 복사하고 결제 여부를 볼 수 있게 남겨 둔다.

export interface SentLink {
  orderRef: string;
  url: string;
  token: string;
  names: string[];
  books: number;
  amount: number;
  env: 'sandbox' | 'live';
  createdAt: string;
  expiresAt: number;    // epoch 초
  /** 마지막으로 확인한 상태 */
  status?: 'unpaid' | 'paid' | 'expired';
}

export const SENT_LINKS_KEY = 'print_paylinks';
const SENT_LIMIT = 30;

function isSent(x: unknown): x is SentLink {
  const o = x as SentLink;
  // 화면이 names.join·금액·만료일을 바로 그리므로 그 칸이 없는 값은 버린다.
  return !!o && typeof o.orderRef === 'string' && typeof o.url === 'string' && typeof o.token === 'string'
    && Array.isArray(o.names) && typeof o.amount === 'number' && typeof o.expiresAt === 'number';
}

export function loadSentLinks(): SentLink[] {
  return readList(SENT_LINKS_KEY, isSent);
}

export function saveSentLinks(items: SentLink[]) {
  writeList(SENT_LINKS_KEY, items.slice(0, SENT_LIMIT));
}

/** 새 링크를 맨 앞에. 오래된 건 30개 넘으면 버린다. */
export function addSentLink(items: SentLink[], link: SentLink): SentLink[] {
  return [link, ...items.filter(i => i.orderRef !== link.orderRef)].slice(0, SENT_LIMIT);
}

export function setSentStatus(items: SentLink[], orderRef: string, status: SentLink['status']): SentLink[] {
  return items.map(i => (i.orderRef === orderRef ? { ...i, status } : i));
}
