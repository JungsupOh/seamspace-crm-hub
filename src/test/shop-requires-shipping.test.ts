// CRM-030 — 서비스 상품(배송 없음) 결제
//   1) 화면과 서버가 같은 배송비 규칙을 쓰는지 (src/lib/shipping.ts ↔ _shared/shop-shipping.ts)
//   2) confirm-shop-payment 가 DB 값으로 배송 여부·배송비·금액을 다시 판단하는지
import { describe, it, expect } from 'vitest';

import { calcShipping as calcClient } from '@/lib/shipping';
import { calcShipping as calcServer } from '../../supabase/functions/_shared/shop-shipping';
import { validateOrder, type ProductRow } from '../../supabase/functions/confirm-shop-payment/logic';

const SERVICE = { id: 'ms-rental-1127', requires_shipping: false, shipping_fee: null } as ProductRow;
const SERVICE2 = { id: 'svc-outsource-1128', requires_shipping: false, shipping_fee: null } as ProductRow;
const BOARDGAME = { id: 'boardgame', requires_shipping: true, shipping_fee: null } as ProductRow;
const KEYRING = { id: 'keyring', requires_shipping: true, shipping_fee: null } as ProductRow;
const DIARY = { id: 'diary', requires_shipping: true, shipping_fee: 3500 } as ProductRow;
const MIND = { id: 'minddiary', requires_shipping: true, shipping_fee: null } as ProductRow; // 디지털

type Fail = { ok: false; status: 400 | 502; error: string };
type Pass = { ok: true; needsShipping: boolean; shippingFee: number; noShippingAddress: string };

// strictNullChecks 가 꺼진 프로젝트라 boolean 판별 유니온이 좁혀지지 않는다 — 캐스트로 처리한다.
const pass = (v: ReturnType<typeof validateOrder>): Pass => {
  if ('error' in v) throw new Error(`통과해야 하는데 거부됨: ${v.error}`);
  return v as Pass;
};
const fail = (v: ReturnType<typeof validateOrder>): Fail => {
  if (!('error' in v)) throw new Error('거부해야 하는데 통과됨');
  return v as Fail;
};

const order = (over: Partial<Parameters<typeof validateOrder>[0]>) => validateOrder({
  items: [{ productId: 'ms-rental-1127', productName: '렌탈', qty: 1, unitPrice: 770000 }],
  products: [SERVICE],
  shipping: null,
  subtotal: 770000,
  shippingFee: 0,
  discount: 0,
  amount: 770000,
  calcShipping: calcServer,
  ...over,
});

describe('배송비 규칙 — 화면과 서버가 같다', () => {
  const subtotals = [0, 10000, 26000, 50000, 55000, 100000, 770000];
  const addresses = ['', '대전광역시 유성구', '제주특별자치도 제주시', '제주특별자치도 제주시 우도면',
    '경상북도 울릉군 울릉읍', '인천광역시 옹진군 북도면', '전라남도 신안군 흑산면'];
  const fixedFees = [null, 0, 3500];

  it('같은 입력이면 같은 결과 (needsShipping true/false × 주소 × 고정 배송비)', () => {
    for (const subtotal of subtotals) {
      for (const needsShipping of [true, false]) {
        for (const address of addresses) {
          for (const fixedFee of fixedFees) {
            const a = calcClient({ subtotal, needsShipping, address, fixedFee });
            const b = calcServer({ subtotal, needsShipping, address, fixedFee });
            expect(b).toEqual(a);
          }
        }
      }
    }
  });
});

describe('validateOrder — 배송 여부는 DB 값으로', () => {
  it('서비스 상품만 있으면 배송지 없이 통과하고 배송비 0', () => {
    const v = order({});
    const r = pass(v);
    expect(r.needsShipping).toBe(false);
    expect(r.shippingFee).toBe(0);
    expect(r.noShippingAddress).toBe('서비스 상품 (배송 없음)');
  });

  it('두 서비스 상품이 섞여도 배송 없음', () => {
    const v = order({
      items: [
        { productId: 'ms-rental-1127', qty: 1, unitPrice: 770000 },
        { productId: 'svc-outsource-1128', qty: 1, unitPrice: 1500000 },
      ],
      products: [SERVICE, SERVICE2],
      subtotal: 2270000,
      amount: 2270000,
    });
    expect(pass(v).needsShipping).toBe(false);
  });

  it('실물 상품인데 배송지가 없으면 거부한다', () => {
    const v = order({
      items: [{ productId: 'boardgame', qty: 1, unitPrice: 30000 }],
      products: [BOARDGAME],
      subtotal: 30000,
      shippingFee: 3000,
      amount: 33000,
    });
    expect(fail(v).status).toBe(400);
  });

  it('실물 상품에 배송지를 주면 통과하고 서버가 계산한 배송비를 돌려준다', () => {
    const v = order({
      items: [{ productId: 'boardgame', qty: 1, unitPrice: 30000 }],
      products: [BOARDGAME],
      shipping: { zipcode: '34141', address: '대전광역시 유성구' },
      subtotal: 30000,
      shippingFee: 3000,
      amount: 33000,
    });
    expect(pass(v).shippingFee).toBe(3000);
  });

  it('클라이언트가 배송비를 0으로 보내면 거부한다', () => {
    const v = order({
      items: [{ productId: 'boardgame', qty: 1, unitPrice: 30000 }],
      products: [BOARDGAME],
      shipping: { zipcode: '34141', address: '대전광역시 유성구' },
      subtotal: 30000,
      shippingFee: 0,
      amount: 30000,
    });
    expect(fail(v).error).toContain('배송비');
  });

  it('제주 주소면 서버가 도서산간 3,000원을 더한다', () => {
    const v = order({
      items: [{ productId: 'boardgame', qty: 1, unitPrice: 10000 }],
      products: [BOARDGAME],
      shipping: { address: '제주특별자치도 제주시' },
      subtotal: 10000,
      shippingFee: 3000, // 화면처럼 3,000 만 보내면 부족하다
      amount: 13000,
    });
    expect(v.ok).toBe(false);

    const ok = order({
      items: [{ productId: 'boardgame', qty: 1, unitPrice: 10000 }],
      products: [BOARDGAME],
      shipping: { address: '제주특별자치도 제주시' },
      subtotal: 10000,
      shippingFee: 6000,
      amount: 16000,
    });
    expect(ok.ok).toBe(true);
  });

  it('고정 배송비 상품은 5만원을 넘어도 배송비가 깎이지 않는다', () => {
    const v = order({
      items: [{ productId: 'diary', qty: 1, unitPrice: 60000 }],
      products: [DIARY],
      shipping: { address: '대전광역시 유성구' },
      subtotal: 60000,
      shippingFee: 3500,
      amount: 63500,
    });
    expect(pass(v).shippingFee).toBe(3500);
  });

  it('쿠폰 할인을 반영한 결제 금액이어야 한다', () => {
    const bad = order({ discount: 5000, amount: 770000 });   // 할인을 빼지 않은 금액
    expect(bad.ok).toBe(false);

    const good = order({ discount: 5000, amount: 765000 });
    expect(good.ok).toBe(true);
  });

  it('상품 합계가 항목 합계와 다르면 거부한다', () => {
    const v = order({ subtotal: 700000, amount: 700000 });
    expect(v.ok).toBe(false);
  });

  it('없는 상품이 섞이면 502 로 멈춘다 (결제 승인 전)', () => {
    const v = order({ items: [{ productId: 'ghost', qty: 1, unitPrice: 1000 }], subtotal: 1000, amount: 1000 });
    expect(fail(v).status).toBe(502);
  });

  it('마음일기(디지털)만 있으면 배송 없이 통과하고 주소 문구가 디지털이다', () => {
    const v = order({
      items: [{ productId: 'minddiary', qty: 1, unitPrice: 40000 }],
      products: [MIND],
      subtotal: 40000,
      amount: 40000,
    });
    expect(pass(v).noShippingAddress).toBe('디지털 상품 (배송 없음)');
  });

  it('실물 + 서비스가 섞이면 배송이 필요하고 배송지가 있어야 한다', () => {
    const items = [
      { productId: 'ms-rental-1127', qty: 1, unitPrice: 770000 },
      { productId: 'keyring', qty: 1, unitPrice: 30000 },
    ];
    const noAddr = order({ items, products: [SERVICE, KEYRING], subtotal: 800000, shippingFee: 0, amount: 800000 });
    expect(noAddr.ok).toBe(false);

    const withAddr = order({
      items, products: [SERVICE, KEYRING],
      shipping: { address: '대전광역시 유성구' },
      subtotal: 800000, shippingFee: 0, amount: 800000, // 80만원 → 5만원당 할인으로 배송비 0
    });
    expect(withAddr.ok).toBe(true);
  });
});
