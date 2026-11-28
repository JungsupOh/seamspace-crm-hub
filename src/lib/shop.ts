// ── 실물 상품 주문 시스템 ────────────────────────────

import { callPublicFn } from '@/lib/public/publicApi';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string;
const HEADERS = { Authorization: `Bearer ${SUPABASE_KEY}`, apikey: SUPABASE_KEY, 'Content-Type': 'application/json' };

// ── 타입 ──────────────────────────────────────────
// 옵션은 두 형태를 모두 받는다.
//   문자열     — 가격이 같은 단순 선택지 (예: 보드게임 '한글판' | '영문판')
//   {label,price} — 선택지마다 가격이 다른 경우 (예: 일기 제본 페이지 구간별 단가)
export type ShopProductOption = string | { label: string; price: number };

export function optionLabel(o: ShopProductOption): string {
  return typeof o === 'string' ? o : o.label;
}

// 선택한 옵션의 단가. 문자열 옵션이면 상품 기본가를 그대로 쓴다.
export function optionPrice(o: ShopProductOption | undefined, basePrice: number): number {
  if (o && typeof o === 'object' && typeof o.price === 'number') return o.price;
  return basePrice;
}

// 수량 옆에 붙일 단위. unit_label이 '1권'/'1개'처럼 명확할 때만 쓴다.
// '10개 1세트'(키링), '1학급 1개월'(마음일기)처럼 수량 단위가 애매한 상품은
// 잘못된 단위를 붙이느니 아무것도 안 붙인다.
export function qtyUnitFromLabel(unitLabel?: string | null): string {
  return unitLabel?.match(/^1([가-힣]{1,2})$/)?.[1] ?? '';
}

export interface ShopProduct {
  id: string;
  name: string;
  description?: string;
  price: number;
  original_price?: number;         // 정가 (할인 전, null이면 할인 없음)
  unit_qty: number;
  unit_label?: string;
  options?: ShopProductOption[];
  image_url?: string;
  detail_image_url?: string;
  active: boolean;
  sort_order: number;
  shipping_fee?: number | null;    // 이 상품만의 고정 배송비. null이면 공통 정책(3,000원 + 무료배송 할인)
  // 배송이 필요한지 — DB shop_products.requires_shipping (CRM-030).
  // 옛 응답·옛 장바구니에는 이 값이 없을 수 있으므로 '없으면 배송 필요'로 본다.
  requires_shipping?: boolean;
}

export interface CartItem {
  productId: string;
  productName: string;
  option?: string;
  qty: number;
  unitPrice: number;
  shippingFee?: number;   // 담을 때의 상품 고정 배송비 스냅샷 (unitPrice와 같은 방식)
  requiresShipping?: boolean;  // 담을 때의 배송 필요 여부 스냅샷. 없으면 true(배송 필요)
}

export interface ShopOrder {
  id: number;
  order_id: string;
  created_at: string;
  status: '결제완료' | '배송준비' | '배송중' | '배송완료' | '취소';
  customer_name: string;
  customer_phone: string;
  customer_email?: string;
  zipcode: string;
  address: string;
  address_detail?: string;
  delivery_memo?: string;
  subtotal: number;
  shipping_fee: number;
  discount: number;
  coupon_code?: string;
  total_amount: number;
  payment_key?: string;
  toss_method?: string;
  carrier?: string;
  tracking_number?: string;
  shipped_at?: string;
  delivered_at?: string;
}

export interface ShopOrderItem {
  id: number;
  order_id: string;
  product_id: string;
  product_name: string;
  option?: string;
  qty: number;
  unit_price: number;
  subtotal: number;
}

// ── 상품 API ──────────────────────────────────────
// 서버 함수 shop-catalog 경유 (HARD-B2b) — 브라우저가 shop_products 를 직접 읽지 않는다.
export async function getShopProducts(): Promise<ShopProduct[]> {
  try {
    const d = await callPublicFn<{ products?: ShopProduct[] }>('shop-catalog', {});
    return Array.isArray(d.products) ? d.products : [];
  } catch { return []; }
}

export async function getShopProduct(id: string): Promise<ShopProduct | null> {
  try {
    const d = await callPublicFn<{ products?: ShopProduct[] }>('shop-catalog', { id });
    return d.products?.[0] ?? null;
  } catch { return null; }
}

// ── 장바구니 (localStorage) ───────────────────────
const CART_KEY = 'seamspace_cart';

export function getCart(): CartItem[] {
  try {
    const raw = localStorage.getItem(CART_KEY);
    if (!raw) return [];
    const data = JSON.parse(raw);
    return Array.isArray(data.items) ? data.items : [];
  } catch { return []; }
}

export function saveCart(items: CartItem[]) {
  localStorage.setItem(CART_KEY, JSON.stringify({ items }));
  // 같은 탭 안의 다른 컴포넌트가 즉시 반영하도록 커스텀 이벤트 발생
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('seamspace_cart_changed'));
  }
}

export function addToCart(item: CartItem) {
  const cart = getCart();
  const existing = cart.find(c => c.productId === item.productId && c.option === item.option);
  if (existing) {
    existing.qty += item.qty;
  } else {
    cart.push(item);
  }
  saveCart(cart);
}

export function updateCartQty(productId: string, option: string | undefined, qty: number) {
  const cart = getCart();
  const item = cart.find(c => c.productId === productId && c.option === option);
  if (item) {
    if (qty <= 0) {
      saveCart(cart.filter(c => !(c.productId === productId && c.option === option)));
    } else {
      item.qty = qty;
      saveCart(cart);
    }
  }
}

export function removeFromCart(productId: string, option?: string) {
  const cart = getCart().filter(c => !(c.productId === productId && c.option === option));
  saveCart(cart);
}

export function clearCart() {
  localStorage.removeItem(CART_KEY);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('seamspace_cart_changed'));
  }
}

// 배송 불필요 상품 (디지털/알림톡 발송). 서비스형 상품과는 별개다 — 이 집합은
// 쿠폰·알림톡 발급 경로를 타므로 동작을 바꾸지 않는다.
const DIGITAL_PRODUCTS = new Set(['minddiary']);

// 배송 여부는 상품 id가 아니라 DB 값(shop_products.requires_shipping)으로 판단한다.
// 값이 없는 옛 장바구니 항목은 배송이 필요한 것으로 본다(안전한 기본값).
export function itemNeedsShipping(item: { requiresShipping?: boolean }): boolean {
  return item.requiresShipping !== false;
}

// 서비스형 상품만 담긴 장바구니인지 (디지털 상품은 제외 — 안내 문구가 다르다)
export function isServiceOnly(cart: { productId: string; requiresShipping?: boolean }[]): boolean {
  return cart.length > 0
    && cart.every(item => !DIGITAL_PRODUCTS.has(item.productId) && !itemNeedsShipping(item));
}

// 결제 화면 필수 입력 검사 — 배송이 필요할 때만 배송지를 요구한다.
export function isCheckoutSubmittable(
  form: { name: string; phone: string; email: string; zipcode?: string; address?: string },
  needsShipping: boolean,
): boolean {
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim());
  const base = Boolean(form.name.trim() && form.phone.trim() && emailValid);
  if (!base) return false;
  return !needsShipping || Boolean(form.zipcode && form.address);
}

import { calcShipping, type ShippingBreakdown } from '@/lib/shipping';

export function getCartTotal(cart: CartItem[], address?: string): {
  subtotal: number;
  shippingFee: number;
  total: number;
  needsShipping: boolean;
  shippingBreakdown: ShippingBreakdown;
} {
  const subtotal = cart.reduce((sum, item) => sum + item.unitPrice * item.qty, 0);
  const hasPhysical = cart.some(
    item => !DIGITAL_PRODUCTS.has(item.productId) && itemNeedsShipping(item),
  );
  const needsShipping = hasPhysical;
  // 고정 배송비 상품이 섞여 있으면 가장 비싼 것 하나만 적용한다.
  // 상품별로 합산하지 않는 이유: 이 스토어는 주문 1건에 배송비 1회 부과 구조다.
  const fixedFees = cart.map(i => i.shippingFee ?? 0).filter(f => f > 0);
  const fixedFee = fixedFees.length > 0 ? Math.max(...fixedFees) : null;
  const shippingBreakdown = calcShipping({ subtotal, needsShipping, address, fixedFee });
  return {
    subtotal,
    shippingFee: shippingBreakdown.total,
    total: subtotal + shippingBreakdown.total,
    needsShipping,
    shippingBreakdown,
  };
}

// ── 주문 API ──────────────────────────────────────
export async function lookupShopOrder(orderId: string, phone: string): Promise<{ order: ShopOrder; items: ShopOrderItem[] } | null> {
  const phoneNorm = phone.replace(/\D/g, '');
  const [orderRes, itemsRes] = await Promise.all([
    fetch(`${SUPABASE_URL}/rest/v1/shop_orders?order_id=eq.${encodeURIComponent(orderId)}&customer_phone=eq.${phoneNorm}&limit=1`, { headers: HEADERS }),
    fetch(`${SUPABASE_URL}/rest/v1/shop_order_items?order_id=eq.${encodeURIComponent(orderId)}`, { headers: HEADERS }),
  ]);
  if (!orderRes.ok) return null;
  const orders: ShopOrder[] = await orderRes.json();
  if (orders.length === 0) return null;
  const items: ShopOrderItem[] = itemsRes.ok ? await itemsRes.json() : [];
  return { order: orders[0], items };
}

// ── 쿠폰 검증 (개별 일련번호, 1회용) ────────────────
export interface ShopCoupon {
  id: number;
  code: string;
  batch_name: string;
  campaign_id?: string;
  discount_type: 'amount' | 'percent';
  discount_value: number;
  min_order: number;
  expires_at: string;
  is_used: boolean;
  active: boolean;
  applicable_products?: string[] | null;
}

export interface CouponValidation {
  valid: boolean;
  discount: number;
  couponName?: string;
  error?: string;
  // 어떤 상품에 적용되었는지 (UI에 표시용)
  applicableLabel?: string;
}

// cartItems가 주어지면 applicable_products와 비교해 적용 가능 여부 판단.
// - applicable_products NULL/빈배열: 전체 적용 (기존 동작)
// - 카트의 product_id가 모두 applicable에 포함: 정상 할인
// - 일부만 일치: applicable 상품 합계에만 할인 적용
// - 하나도 일치 X: 거부
// 서버 함수 shop-validate-coupon 경유 (HARD-B2b).
// 원본은 쿠폰 행을 통째로 받아 브라우저에서 계산했다 — 할인율·최소주문·적용상품이 다 내려갔고
// 코드를 바꿔 가며 쿠폰을 쓸어볼 수도 있었다. 이제 서버가 계산해 결과만 준다.
// 반환 모양(CouponValidation)과 문구는 그대로다.
export async function validateShopCoupon(
  code: string,
  subtotal: number,
  cartItems?: Array<{ productId: string; unitPrice: number; qty: number }>,
): Promise<CouponValidation> {
  if (!code.trim()) return { valid: false, discount: 0, error: '쿠폰 코드를 입력해주세요.' };
  try {
    return await callPublicFn<CouponValidation>('shop-validate-coupon', {
      code: code.trim(),
      subtotal,
      ...(cartItems ? { cartItems } : {}),
    });
  } catch {
    return { valid: false, discount: 0, error: '쿠폰 조회 실패' };
  }
}

// 쿠폰 사용 처리 — HARD-B2c 에서 서버 함수로 옮겼다.
//
// 원본은 RPC `use_shop_coupon` 을 공개 키로 불렀다. 그 함수는 SECURITY DEFINER 가
// **아니라서** 호출자(anon) 권한으로 돌았고, 그래서 shop_coupons 의 공개 정책을
// 닫을 수 없었다. 게다가 코드만 알면 남의 쿠폰을 태울 수 있었다 — orderId·phone 은
// 기록만 될 뿐 검증되지 않았다. 이제 서버가 주문 존재·전화번호·쿠폰코드를 대조한다.
//
// 실패를 삼키는 것은 원본과 같다(.catch(() => {})). 결제는 이미 끝난 뒤이고,
// 쿠폰 기록이 늦어도 사용자 화면을 막지 않아야 한다.
export async function markCouponUsed(code: string, orderId: string, phone: string): Promise<void> {
  await callPublicFn<{ ok?: boolean; error?: string }>('shop-use-coupon', {
    code, orderId, phone,
  }).catch(() => {});
}

// 쿠폰 배치 생성 (관리자용)
export async function createCouponBatch(params: {
  batchName: string;
  prefix: string;
  count: number;
  campaignId?: string;
  discountType: 'amount' | 'percent';
  discountValue: number;
  minOrder: number;
  expiresAt: string;
}): Promise<ShopCoupon[]> {
  const randomCode = () => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 혼동 문자 제외 (0O1I)
    return Array.from(crypto.getRandomValues(new Uint8Array(6)), b => chars[b % chars.length]).join('');
  };
  const coupons = [];
  const usedCodes = new Set<string>();
  for (let i = 0; i < params.count; i++) {
    let code: string;
    do { code = `${params.prefix}-${randomCode()}`; } while (usedCodes.has(code));
    usedCodes.add(code);
    coupons.push({
      code,
      batch_name: params.batchName,
      campaign_id: params.campaignId || null,
      discount_type: params.discountType,
      discount_value: params.discountValue,
      min_order: params.minOrder,
      expires_at: params.expiresAt,
    });
  }
  const r = await fetch(`${SUPABASE_URL}/rest/v1/shop_coupons`, {
    method: 'POST',
    headers: { ...HEADERS, Prefer: 'return=representation' },
    body: JSON.stringify(coupons),
  });
  if (!r.ok) throw new Error('쿠폰 배치 생성 실패');
  return r.json();
}

// 고객용: 이름+전화번호로 최근 1개월 주문 목록 조회
// 서버 함수 shop-lookup-orders 경유 (HARD-B2b).
// 조건(이름 + 휴대폰 일치, 최근 30일)은 그대로. 결제 내부값(payment_key 등)은 서버가 뺀다.
export async function lookupMyOrders(name: string, phone: string): Promise<{ order: ShopOrder; items: ShopOrderItem[] }[]> {
  try {
    const d = await callPublicFn<{ orders?: { order: ShopOrder; items: ShopOrderItem[] }[] }>(
      'shop-lookup-orders', { name, phone });
    return Array.isArray(d.orders) ? d.orders : [];
  } catch { return []; }
}

// 관리자용: 전체 주문 조회
export async function getAllShopOrders(): Promise<ShopOrder[]> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/shop_orders?order=created_at.desc&limit=500`, { headers: HEADERS });
  if (!r.ok) return [];
  return r.json();
}

// 관리자용: 주문 상태 업데이트
export async function updateShopOrderStatus(orderId: string, updates: Partial<ShopOrder>): Promise<void> {
  await fetch(`${SUPABASE_URL}/rest/v1/shop_orders?order_id=eq.${encodeURIComponent(orderId)}`, {
    method: 'PATCH',
    headers: HEADERS,
    body: JSON.stringify(updates),
  });
}
