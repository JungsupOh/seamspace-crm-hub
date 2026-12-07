// /print 묶음 주문 — 여러 사용자의 책을 주문 한 건(배송지 하나)으로 넣는다.
//
// 스위트북 주문 API 는 원래 "책 여러 권 + 배송지 하나" 를 받는다. 막혀 있던 건 화면이
// 한 번에 한 사용자만 다루고, 다른 아이디를 조회하면 앞 사람의 책 목록이 사라지는 점이다.
// 그래서 사용자별로 책을 만든 뒤 여기 바구니에 담아 두고, 마지막에 한 번에 주문한다.
//
// **localStorage 에 둔다.** 3명을 차례로 조회·생성하는 데 시간이 걸리고, 그사이 새로고침이나
// 로그인 만료가 나도 이미 만든 책(스위트북에 FINALIZED 로 올라가 있다)을 잃으면 안 된다.
//
// 가격은 여기서 다시 계산하지 않는다. 사용자별 견적(/api/print/quote)이 매긴 상품 금액을
// 그대로 더하고, 배송비만 한 번 붙인다 — 같은 계산을 두 벌 두지 않는다(print.ts 머리말).

import type { OrderContext, Quote, GeneratedFile } from './print';

export interface BundleVolume {
  volume: number;
  from: string;
  to: string;
  pages: number;
  blanks: number;
  price: number | null;
  bookUid: string;
}

export interface BundleItem {
  username: string;
  name: string;
  includeSecret: boolean;
  /** 스위트북 환경. Sandbox 책과 운영 책은 한 주문에 섞을 수 없다. */
  env: 'sandbox' | 'live';
  volumes: BundleVolume[];
  productTotal: number;
  /** 이 사용자를 따로 주문했다면 붙었을 배송비 — 묶음 절감액 계산에 쓴다 */
  shippingFee: number;
  addedAt: string;
}

export const BUNDLE_KEY = 'print_bundle';

function isItem(x: unknown): x is BundleItem {
  const o = x as BundleItem;
  return !!o && typeof o.username === 'string' && Array.isArray(o.volumes)
    && o.volumes.every(v => v && typeof v.bookUid === 'string' && v.bookUid.length > 0)
    && typeof o.productTotal === 'number';
}

/** 저장값이 깨져 있으면 빈 바구니로 본다 — 화면이 터지는 것보다 낫다. */
export function loadBundle(): BundleItem[] {
  try {
    const raw = localStorage.getItem(BUNDLE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isItem) : [];
  } catch {
    return [];
  }
}

export function saveBundle(items: BundleItem[]) {
  try {
    if (items.length) localStorage.setItem(BUNDLE_KEY, JSON.stringify(items));
    else localStorage.removeItem(BUNDLE_KEY);
  } catch {
    // 저장소가 막혀 있어도 이번 화면에서는 계속 쓸 수 있어야 한다.
  }
}

/**
 * 방금 만든 책으로 바구니 항목을 만든다.
 * 책이 하나라도 스위트북에 안 올라가 있으면 null — 주문할 수 없는 항목을 담지 않는다.
 */
export function makeBundleItem(params: {
  username: string; name: string; includeSecret: boolean;
  quote: Quote; files: GeneratedFile[];
}): BundleItem | null {
  const { quote, files } = params;
  if (!files.length || files.length !== quote.volumes.length) return null;
  const volumes: BundleVolume[] = [];
  for (let i = 0; i < files.length; i++) {
    const book = files[i].book;
    if (!book?.bookUid) return null;
    const v = quote.volumes[i];
    volumes.push({
      volume: v.volume, from: v.from, to: v.to, pages: files[i].pages,
      blanks: files[i].blanks ?? v.blanks ?? 0, price: v.price, bookUid: book.bookUid,
    });
  }
  return {
    username: params.username,
    name: params.name || params.username,
    includeSecret: params.includeSecret,
    env: files[0].book!.env,
    volumes,
    productTotal: quote.productTotal,
    shippingFee: quote.shippingFee,
    addedAt: new Date().toISOString(),
  };
}

export type AddResult =
  | { ok: true; items: BundleItem[]; replaced: boolean }
  | { ok: false; error: string };

/**
 * 바구니에 담는다. 같은 아이디가 이미 있으면 새 책으로 바꾼다 — 같은 사람 책이
 * 두 벌 주문되는 것보다, 다시 만든 쪽이 최신이라고 보는 게 맞다.
 */
export function addToBundle(items: BundleItem[], item: BundleItem): AddResult {
  const others = items.filter(i => i.username !== item.username);
  const clash = others.find(i => i.env !== item.env);
  if (clash) {
    return {
      ok: false,
      error: `${clash.name}님 책은 ${envLabel(clash.env)}, 이번 책은 ${envLabel(item.env)} 환경에서 만들어져 한 주문에 넣을 수 없습니다.`,
    };
  }
  return { ok: true, items: [...others, item], replaced: others.length !== items.length };
}

export function removeFromBundle(items: BundleItem[], username: string): BundleItem[] {
  return items.filter(i => i.username !== username);
}

/** 주문이 들어간 책이 들어 있는 항목은 바구니에서 뺀다(같은 책을 두 번 주문하지 않게). */
export function dropOrderedBooks(items: BundleItem[], orderedBookUids: string[]): BundleItem[] {
  const done = new Set(orderedBookUids);
  return items.filter(i => !i.volumes.some(v => done.has(v.bookUid)));
}

function envLabel(env: 'sandbox' | 'live') {
  return env === 'live' ? '운영' : '테스트(Sandbox)';
}

export function bundleBookUids(items: BundleItem[]): string[] {
  return items.flatMap(i => i.volumes.map(v => v.bookUid));
}

export interface BundleTotals {
  people: number;
  books: number;
  pages: number;
  productTotal: number;
  /** 묶음 배송비 — 한 번만 붙는다 */
  shippingFee: number;
  grandTotal: number;
  /** 사람마다 따로 주문했을 때보다 덜 내는 배송비 */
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

/**
 * print_orders 에 남길 맥락.
 *
 * 스위트북 주문번호 하나에 기록이 한 줄(vendor_order_uid unique)이라 여러 사람을
 * 한 줄에 담는다. 아이디는 쉼표로 잇고, 권마다 누구 책인지 volumes 에 적는다 —
 * 웹훅 알림톡의 상품명은 diary_name 과 권수로 만들어진다.
 */
export function bundleOrderContext(items: BundleItem[]): OrderContext {
  const t = bundleTotals(items);
  return {
    username: items.map(i => i.username).join(','),
    name: items.map(i => i.name).join('·'),
    vendor: 'sweetbook',
    // 한 명이라도 비밀글을 뺐으면 '포함'으로 적지 않는다. 사람별 값은 volumes 에 있다.
    includeSecret: items.every(i => i.includeSecret),
    volumes: items.flatMap(i => i.volumes.map(v => ({
      volume: v.volume, from: v.from, to: v.to, pages: v.pages, price: v.price,
      username: i.username, name: i.name, includeSecret: i.includeSecret, bookUid: v.bookUid,
    }))),
    productAmount: t.productTotal,
    shippingFee: t.shippingFee,
    totalAmount: t.grandTotal,
    bundle: true,
  };
}
