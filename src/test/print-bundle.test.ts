// /print 묶음 → 결제 링크. 여러 사용자의 책을 링크 하나(배송지 하나)로 보낸다.
// 결제 전에는 스위트북에 아무것도 없고, PDF 는 우리 버킷에 보관된다(HeldPdf).
import { beforeEach, describe, expect, it } from 'vitest';
import type { GeneratedFile, HeldPdf, Quote } from '../lib/print';
import {
  BUNDLE_KEY, SENT_LINKS_KEY, addSentLink, addToBundle, bundleTotals, loadBundle, loadSentLinks,
  makeBundleItem, payLinkPeople, removeFromBundle, saveBundle, saveSentLinks, setSentStatus,
  type BundleItem, type SentLink,
} from '../lib/printBundle';

function held(path: string, pages = 120): HeldPdf {
  return { path, coverPath: path.replace('inner', 'cover'), pages, spec: 'PHOTOBOOK_A5_SC', title: 't', ref: `PRINT-${path}` };
}

function item(username: string, over: Partial<BundleItem> = {}): BundleItem {
  return {
    username, name: `${username}이름`, includeSecret: true,
    volumes: [{ volume: 1, from: '2026-03', to: '2026-12', pages: 120, blanks: 0, price: 29000, held: held(`${username}/1_inner.pdf`) }],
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

function file(h: HeldPdf | null, pages = 100): GeneratedFile {
  return { name: 'x.pdf', url: 'u', pages, bytes: 1, skipped: [], blanks: 0, held: h ?? undefined };
}

function sent(ref: string, over: Partial<SentLink> = {}): SentLink {
  return {
    orderRef: ref, url: `https://x/shop/print/pay?t=${ref}`, token: `tok-${ref}`, names: ['가'], books: 1,
    amount: 25000, env: 'sandbox', createdAt: '2026-12-07T00:00:00Z', expiresAt: 2_000_000_000, ...over,
  };
}

describe('묶음 합계', () => {
  it('세 명을 묶으면 배송비는 한 번만 붙고, 따로 보낼 때보다 6,000원 덜 낸다', () => {
    const t = bundleTotals([item('a'), item('b'), item('c')]);
    expect(t).toMatchObject({ people: 3, books: 3, productTotal: 87000, shippingFee: 3000, grandTotal: 90000, shippingSaved: 6000 });
  });

  it('빈 바구니는 0원 — 배송비도 붙지 않는다', () => {
    expect(bundleTotals([])).toMatchObject({ people: 0, shippingFee: 0, grandTotal: 0, shippingSaved: 0 });
  });

  it('분권된 사람은 권마다 페이지가 합쳐진다', () => {
    const two = item('a', {
      volumes: [
        { volume: 1, from: '2026-01', to: '2026-06', pages: 200, blanks: 0, price: 35000, held: held('a/1_inner.pdf', 200) },
        { volume: 2, from: '2026-07', to: '2026-12', pages: 180, blanks: 0, price: 26000, held: held('a/2_inner.pdf', 180) },
      ],
      productTotal: 61000,
    });
    expect(bundleTotals([two, item('b')])).toMatchObject({ books: 3, pages: 500 });
  });
});

describe('담기·빼기', () => {
  it('같은 아이디를 다시 담으면 새 PDF 로 바꾼다 (같은 사람 책이 두 벌 나가지 않게)', () => {
    const r = addToBundle([item('a'), item('b')], item('a', { productTotal: 1 }));
    expect(r.replaced).toBe(true);
    expect(r.items.map(i => i.username)).toEqual(['b', 'a']);
    expect(r.items.find(i => i.username === 'a')!.productTotal).toBe(1);
  });

  it('빼기', () => {
    expect(removeFromBundle([item('a'), item('b')], 'a').map(i => i.username)).toEqual(['b']);
  });
});

describe('방금 만든 PDF → 바구니 항목', () => {
  it('권마다 보관 PDF·페이지·가격을 옮긴다', () => {
    const it2 = makeBundleItem({
      username: 'wee', name: '위', includeSecret: false,
      quote: quote([{ price: 20000 }, { price: 13000, from: '2026-07', to: '2026-12' }], 33000),
      files: [file(held('wee/1_inner.pdf', 200), 200), file(held('wee/2_inner.pdf', 60), 60)],
    });
    expect(it2).not.toBeNull();
    expect(it2!.volumes.map(v => [v.held.path, v.pages, v.price])).toEqual([
      ['wee/1_inner.pdf', 200, 20000], ['wee/2_inner.pdf', 60, 13000],
    ]);
    expect(it2!.productTotal).toBe(33000);
    expect(it2!.includeSecret).toBe(false);
  });

  it('보관되지 않은 권이 하나라도 있으면 담지 않는다', () => {
    expect(makeBundleItem({
      username: 'w', name: 'w', includeSecret: true,
      quote: quote([{}, {}], 40000), files: [file(held('w/1_inner.pdf')), file(null)],
    })).toBeNull();
  });

  it('견적 권수와 만든 권수가 다르면 담지 않는다 (만드는 도중 멈춘 경우)', () => {
    expect(makeBundleItem({
      username: 'w', name: 'w', includeSecret: true,
      quote: quote([{}, {}], 40000), files: [file(held('w/1_inner.pdf'))],
    })).toBeNull();
  });
});

describe('결제 링크 요청', () => {
  it('보관 PDF 를 싣고, 가격은 보내지 않는다 (서버가 다시 매긴다)', () => {
    const people = payLinkPeople([item('a'), item('b', { includeSecret: false })]);
    expect(people.map(p => [p.username, p.includeSecret])).toEqual([['a', true], ['b', false]]);
    expect(people[0].volumes[0].held.path).toBe('a/1_inner.pdf');
    expect(JSON.stringify(people)).not.toContain('price');
    expect(JSON.stringify(people)).not.toContain('productTotal');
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

  it('옛 바구니(스위트북 책 번호만 있고 보관 PDF 가 없는 항목)는 버린다', () => {
    localStorage.setItem(BUNDLE_KEY, JSON.stringify([
      item('a'),
      { ...item('b'), volumes: [{ volume: 1, from: '', to: '', pages: 50, blanks: 0, price: 1, bookUid: 'bk' }] },
    ]));
    expect(loadBundle().map(i => i.username)).toEqual(['a']);
  });
});

describe('보낸 결제 링크', () => {
  beforeEach(() => localStorage.clear());

  it('새 링크가 맨 앞, 같은 주문번호는 하나만', () => {
    const list = addSentLink(addSentLink([sent('A')], sent('B')), sent('A', { amount: 1 }));
    expect(list.map(l => l.orderRef)).toEqual(['A', 'B']);
    expect(list[0].amount).toBe(1);
  });

  it('30개까지만 남긴다', () => {
    let list: SentLink[] = [];
    for (let i = 0; i < 35; i++) list = addSentLink(list, sent(`R${i}`));
    expect(list).toHaveLength(30);
    expect(list[0].orderRef).toBe('R34');
  });

  it('상태 갱신', () => {
    expect(setSentStatus([sent('A'), sent('B')], 'B', 'paid').map(l => l.status)).toEqual([undefined, 'paid']);
  });

  it('저장·읽기, 깨진 값은 버린다', () => {
    saveSentLinks([sent('A')]);
    expect(loadSentLinks().map(l => l.orderRef)).toEqual(['A']);
    localStorage.setItem(SENT_LINKS_KEY, '[{"x":1}]');
    expect(loadSentLinks()).toEqual([]);
  });
});
