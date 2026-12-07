// /print 묶음 주문 — 여러 사용자의 책을 배송지 하나로 한 주문에 넣는다.
import { beforeEach, describe, expect, it } from 'vitest';
import type { GeneratedFile, Quote } from '../lib/print';
import {
  BUNDLE_KEY, addToBundle, bundleBookUids, bundleOrderContext, bundleTotals,
  dropOrderedBooks, loadBundle, makeBundleItem, removeFromBundle, saveBundle,
  type BundleItem,
} from '../lib/printBundle';

function item(username: string, over: Partial<BundleItem> = {}): BundleItem {
  return {
    username, name: `${username}이름`, includeSecret: true, env: 'sandbox',
    volumes: [{ volume: 1, from: '2026-03', to: '2026-12', pages: 120, blanks: 0, price: 29000, bookUid: `bk-${username}-1` }],
    productTotal: 29000, shippingFee: 3000, addedAt: '2026-12-07T00:00:00Z',
    ...over,
  };
}

function quote(volumes: Partial<Quote['volumes'][number]>[], productTotal: number): Quote {
  return {
    printable: true, needsPadding: false, padPages: 0, padSheets: 0,
    vendor: {} as Quote['vendor'], totalDiaries: 0, totalPages: 0,
    volumes: volumes.map((v, i) => ({
      volume: i + 1, from: '2026-01', to: '2026-06', months: [], diaries: 0, blanks: 0, pages: 100, price: 20000, ...v,
    })),
    productTotal, shippingFee: 3000, grandTotal: productTotal + 3000, warnings: [],
  };
}

function file(bookUid: string | null, pages = 100, env: 'sandbox' | 'live' = 'sandbox'): GeneratedFile {
  return {
    name: 'x.pdf', url: 'u', pages, bytes: 1, skipped: [], blanks: 0,
    book: bookUid ? { bookUid, spec: 'PHOTOBOOK_A5_SC', env, title: 't', externalRef: 'r' } : undefined,
  };
}

describe('묶음 합계', () => {
  it('세 명을 묶으면 배송비는 한 번만 붙고, 따로 주문할 때보다 6,000원 덜 낸다', () => {
    const t = bundleTotals([item('a'), item('b'), item('c')]);
    expect(t.people).toBe(3);
    expect(t.books).toBe(3);
    expect(t.productTotal).toBe(87000);
    expect(t.shippingFee).toBe(3000);
    expect(t.grandTotal).toBe(90000);
    expect(t.shippingSaved).toBe(6000);
  });

  it('빈 바구니는 0원 — 배송비도 붙지 않는다', () => {
    expect(bundleTotals([])).toMatchObject({ people: 0, shippingFee: 0, grandTotal: 0, shippingSaved: 0 });
  });

  it('분권된 사람의 책은 권마다 다 들어간다', () => {
    const two = item('a', {
      volumes: [
        { volume: 1, from: '2026-01', to: '2026-06', pages: 200, blanks: 0, price: 35000, bookUid: 'a1' },
        { volume: 2, from: '2026-07', to: '2026-12', pages: 180, blanks: 0, price: 26000, bookUid: 'a2' },
      ],
      productTotal: 61000,
    });
    expect(bundleBookUids([two, item('b')])).toEqual(['a1', 'a2', 'bk-b-1']);
    expect(bundleTotals([two, item('b')]).pages).toBe(500);
  });
});

describe('담기·빼기', () => {
  it('같은 아이디를 다시 담으면 새 책으로 바꾼다 (같은 사람 책이 두 벌 주문되지 않게)', () => {
    const r = addToBundle([item('a'), item('b')], item('a', { productTotal: 1 }));
    expect('error' in r).toBe(false);
    if ('error' in r) return;
    expect(r.replaced).toBe(true);
    expect(r.items.map(i => i.username)).toEqual(['b', 'a']);
    expect(r.items.find(i => i.username === 'a')!.productTotal).toBe(1);
  });

  it('Sandbox 책과 운영 책은 한 주문에 섞지 않는다', () => {
    const r = addToBundle([item('a')], item('b', { env: 'live' }));
    expect('error' in r && r.error).toContain('한 주문에 넣을 수 없습니다');
  });

  it('빼기', () => {
    expect(removeFromBundle([item('a'), item('b')], 'a').map(i => i.username)).toEqual(['b']);
  });

  it('주문이 들어간 책이 든 항목은 바구니에서 빠진다', () => {
    const left = dropOrderedBooks([item('a'), item('b'), item('c')], ['bk-a-1', 'bk-c-1']);
    expect(left.map(i => i.username)).toEqual(['b']);
  });
});

describe('방금 만든 책 → 바구니 항목', () => {
  it('권마다 책 번호·페이지·가격을 옮긴다', () => {
    const it2 = makeBundleItem({
      username: 'wee', name: '위', includeSecret: false,
      quote: quote([{ price: 20000 }, { price: 13000, from: '2026-07', to: '2026-12' }], 33000),
      files: [file('b1', 200), file('b2', 60)],
    });
    expect(it2).not.toBeNull();
    expect(it2!.volumes.map(v => [v.bookUid, v.pages, v.price])).toEqual([['b1', 200, 20000], ['b2', 60, 13000]]);
    expect(it2!.productTotal).toBe(33000);
    expect(it2!.includeSecret).toBe(false);
    expect(it2!.env).toBe('sandbox');
  });

  it('스위트북에 안 올라간 권이 하나라도 있으면 담지 않는다', () => {
    expect(makeBundleItem({
      username: 'w', name: 'w', includeSecret: true,
      quote: quote([{}, {}], 40000), files: [file('b1'), file(null)],
    })).toBeNull();
  });

  it('견적 권수와 만든 권수가 다르면 담지 않는다 (만드는 도중 멈춘 경우)', () => {
    expect(makeBundleItem({
      username: 'w', name: 'w', includeSecret: true,
      quote: quote([{}, {}], 40000), files: [file('b1')],
    })).toBeNull();
  });
});

describe('주문 기록 맥락', () => {
  it('한 줄에 여러 사람을 담고, 권마다 누구 책인지 남긴다', () => {
    const ctx = bundleOrderContext([item('a'), item('b', { includeSecret: false })]);
    expect(ctx.username).toBe('a,b');
    expect(ctx.name).toBe('a이름·b이름');
    expect(ctx.vendor).toBe('sweetbook');
    expect(ctx.bundle).toBe(true);
    expect(ctx.includeSecret).toBe(false);   // 한 명이라도 뺐으면 '포함'으로 적지 않는다
    expect(ctx.volumes.map(v => [v.username, v.bookUid, v.includeSecret])).toEqual([
      ['a', 'bk-a-1', true], ['b', 'bk-b-1', false],
    ]);
    expect(ctx.productAmount).toBe(58000);
    expect(ctx.shippingFee).toBe(3000);
    expect(ctx.totalAmount).toBe(61000);
  });
});

describe('저장', () => {
  beforeEach(() => localStorage.clear());

  it('저장했다가 다시 읽는다 (새로고침해도 바구니가 남는다)', () => {
    saveBundle([item('a'), item('b')]);
    expect(loadBundle().map(i => i.username)).toEqual(['a', 'b']);
  });

  it('비우면 키를 지운다', () => {
    saveBundle([item('a')]);
    saveBundle([]);
    expect(localStorage.getItem(BUNDLE_KEY)).toBeNull();
  });

  it('깨진 값은 빈 바구니로 본다', () => {
    localStorage.setItem(BUNDLE_KEY, '{not json');
    expect(loadBundle()).toEqual([]);
    localStorage.setItem(BUNDLE_KEY, '{"a":1}');
    expect(loadBundle()).toEqual([]);
  });

  it('책 번호가 빠진 항목은 버린다 (주문할 수 없는 항목)', () => {
    localStorage.setItem(BUNDLE_KEY, JSON.stringify([
      item('a'),
      { ...item('b'), volumes: [{ volume: 1, from: '', to: '', pages: 1, blanks: 0, price: 1, bookUid: '' }] },
    ]));
    expect(loadBundle().map(i => i.username)).toEqual(['a']);
  });
});
