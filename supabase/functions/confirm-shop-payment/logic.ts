// confirm-shop-payment 의 순수 로직 — 배송 여부와 결제 금액을 서버에서 다시 판단한다.
//
// 왜: 배송이 필요 없는 상품(렌탈·외주용역)은 배송지·배송비 없이 결제된다.
// 그 판단을 브라우저가 보낸 값으로 하면, 배송비를 0으로 바꿔 보내는 것만으로
// 실물 주문의 배송비를 피할 수 있다. 그래서 **DB(shop_products.requires_shipping)**
// 로 판단하고, 배송비도 서버가 같은 규칙으로 다시 계산해 대조한다.
// (calcShipping 은 호출부가 넘긴다 — Deno 함수와 화면이 같은 규칙을 쓰는지
//  src/test/shop-requires-shipping.test.ts 가 양쪽을 비교한다.)

export interface OrderItemInput {
  productId: string;
  productName?: string;
  qty: number;
  unitPrice: number;
}

export interface ProductRow {
  id: string;
  requires_shipping?: boolean | null;
  shipping_fee?: number | null;
}

export interface ShippingInput {
  zipcode?: string;
  address?: string;
  addressDetail?: string;
  memo?: string;
}

export interface ShippingBreakdown {
  total: number;
}

export type CalcShipping = (params: {
  subtotal: number;
  needsShipping: boolean;
  address?: string;
  fixedFee?: number | null;
}) => ShippingBreakdown;

/** 쿠폰·알림톡을 발급하는 디지털 상품. 배송이 필요 없다(기존 동작 그대로). */
export const DIGITAL_PRODUCT_IDS = ['minddiary'] as const;

const DIGITAL = new Set<string>(DIGITAL_PRODUCT_IDS);

/**
 * 상품 행이 없으면 배송이 필요한 것으로 본다(안전한 기본값).
 * 값이 true/false 로 내려오면 그 값을 쓴다.
 */
export function productRequiresShipping(product: ProductRow | undefined): boolean {
  return product?.requires_shipping !== false;
}

export type OrderVerdict =
  | {
      ok: true;
      needsShipping: boolean;
      shippingFee: number;
      /** 배송지가 없을 때 주문에 남길 고정 문구 */
      noShippingAddress: string;
    }
  | { ok: false; status: 400 | 502; error: string };

/**
 * 배송 여부·배송비·금액을 검증한다.
 *
 * - 상품 행을 하나라도 찾지 못하면 502 (결제 승인 전에 멈춘다).
 * - 배송 필요 상품이 하나라도 있으면 shipping.address 가 있어야 한다.
 * - 배송비는 서버가 다시 계산한 값과 같아야 한다(클라이언트 값을 믿지 않는다).
 * - amount = subtotal + shippingFee - discount 여야 한다.
 */
export function validateOrder(params: {
  items: OrderItemInput[];
  products: ProductRow[];
  shipping: ShippingInput | null;
  subtotal: number;
  shippingFee: number;
  discount: number | null | undefined;
  amount: number;
  calcShipping: CalcShipping;
}): OrderVerdict {
  const { items, products, shipping, subtotal, shippingFee, amount, calcShipping } = params;
  const discount = params.discount ?? 0;

  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, status: 400, error: "주문 상품이 없습니다." };
  }

  const byId = new Map(products.map((p) => [p.id, p]));
  const missing = items.filter((it) => !byId.has(it.productId)).map((it) => it.productId);
  if (missing.length > 0) {
    console.error("[confirm-shop-payment] 상품 행 없음:", missing);
    return { ok: false, status: 502, error: "상품 정보를 확인할 수 없습니다." };
  }

  const serviceItems = items.filter((it) => !DIGITAL.has(it.productId));
  const needsShipping = serviceItems.some((it) => productRequiresShipping(byId.get(it.productId)));

  // 배송이 필요한 주문은 배송지가 있어야 한다.
  if (needsShipping && !(shipping?.address ?? "").trim()) {
    return { ok: false, status: 400, error: "배송지가 필요합니다." };
  }

  // 상품 합계 = 항목 합계 (클라이언트 값끼리 어긋나면 받지 않는다)
  const itemsSubtotal = items.reduce((sum, it) => sum + it.unitPrice * it.qty, 0);
  if (itemsSubtotal !== subtotal) {
    return { ok: false, status: 400, error: "상품 금액이 일치하지 않습니다." };
  }

  // 배송비 — 서버가 같은 규칙으로 다시 계산한다.
  // 고정 배송비 상품이 섞여 있으면 가장 비싼 것 하나만 적용(화면과 같은 규칙).
  const fixedFees = serviceItems
    .map((it) => byId.get(it.productId)?.shipping_fee ?? 0)
    .filter((fee) => fee > 0);
  const fixedFee = needsShipping && fixedFees.length > 0 ? Math.max(...fixedFees) : null;
  const expected = calcShipping({
    subtotal,
    needsShipping,
    address: `${shipping?.address ?? ""} ${shipping?.addressDetail ?? ""}`.trim(),
    fixedFee,
  }).total;

  if (shippingFee !== expected) {
    console.warn("[confirm-shop-payment] 배송비 불일치:", { shippingFee, expected, needsShipping });
    return { ok: false, status: 400, error: "배송비가 일치하지 않습니다." };
  }

  if (amount !== subtotal + expected - discount) {
    console.warn("[confirm-shop-payment] 금액 불일치:", { amount, subtotal, expected, discount });
    return { ok: false, status: 400, error: "결제 금액이 일치하지 않습니다." };
  }

  const hasDigital = items.some((it) => DIGITAL.has(it.productId));
  const hasService = serviceItems.some((it) => !productRequiresShipping(byId.get(it.productId)));
  const noShippingAddress = hasDigital && !hasService
    ? "디지털 상품 (배송 없음)"
    : "서비스 상품 (배송 없음)";

  return { ok: true, needsShipping, shippingFee: expected, noShippingAddress };
}
