// @vitest-environment jsdom
// 마운트 스모크 — **첫 렌더에서 데이터가 아직 없을 때 터지지 않는가** (M030)
//
// 왜 이 시험이 필요한가
//   2026-11-18 새벽, 파트너 포털이 운영에서 **흰 화면**이었다(`5da227c` 로 핫픽스).
//   `partner` 가 첫 렌더에서 null 인데 본문이 `partner.id` 를 읽어 터진 것이다.
//   그때 **vitest·build·tsc 가 전부 통과하고 있었다.** 순수 함수 시험과 타입 검사는
//   "값이 아직 없는 순간"을 보지 못한다. 그래서 **마운트해 본다.**
//
// 네 상태로 마운트한다
//   (a) 첫 렌더 — 응답이 **영영 오지 않음**(로딩 중에 멈춰 있는 상태)
//   (b) **빈 응답** — 조회는 됐는데 줄이 0개
//   (c) **실패 응답** — fetch 가 거부됨
//   (d) 정상
//
// 터졌는지 어떻게 아나
//   React 는 렌더 예외를 `console.error` 로 뱉고 트리를 비운다. 그래서
//   **`console.error` 를 가로채** 예외 흔적이 있는지 보고, **DOM 이 비지 않았는지**도 본다.

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

// ───────────────────────── 틀 ─────────────────────────

/** 영영 오지 않는 응답 — "아직 로딩 중"을 그대로 흉내 낸다 */
const PENDING = () => new Promise<never>(() => { /* 끝나지 않는다 */ });

let errors: string[] = [];
let spy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errors = [];
  spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(' '));
  });
});
afterEach(() => { spy.mockRestore(); vi.clearAllMocks(); });

/** React 가 렌더 중 터졌다는 흔적 */
function renderCrash(): string | null {
  const bad = errors.find(e =>
    /The above error occurred in|Consider adding an error boundary|Cannot read propert|is not a function|undefined is not an object/i
      .test(e));
  return bad ?? null;
}

async function mount(el: ReactElement): Promise<HTMLElement> {
  const qc = new QueryClient({ defaultOptions: {
    queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  // 라우터도 함께 — 화면 안에서 `useLocation`·`<Link>` 를 쓴다
  const { container } = render(
    <MemoryRouter><QueryClientProvider client={qc}>{el}</QueryClientProvider></MemoryRouter>);
  // 한 박자 기다려 effect·query 가 돌게 한다
  await waitFor(() => expect(container).toBeTruthy());
  await new Promise(r => setTimeout(r, 0));
  return container;
}

/** 네 상태를 한 번에 돌린다. `setup(state)` 가 가짜를 꽂는다. */
function fourStates(
  name: string,
  setup: (state: 'pending' | 'empty' | 'failed' | 'ok') => void,
  el: () => ReactElement,
  opts: { allowEmptyDom?: boolean } = {},
) {
  describe(name, () => {
    for (const state of ['pending', 'empty', 'failed', 'ok'] as const) {
      it(`${state} — 렌더 중 터지지 않는다`, async () => {
        setup(state);
        // ⚠️ `expect(async () => …).not.toThrow()` 는 **기다리지 않는다** —
        //    비동기 예외도 DOM 도 못 본다. 그래서 그냥 await 하고 잡는다.
        let c: HTMLElement | null = null;
        let thrown: unknown = null;
        try { c = await mount(el()); } catch (e) { thrown = e; }
        expect(thrown, `마운트가 던졌다: ${String(thrown)}`).toBeNull();
        const crash = renderCrash();
        expect(crash, `렌더 예외:\n${crash}`).toBeNull();
        // 트리가 통째로 비면 흰 화면이다(비어도 되는 구역은 예외)
        if (!opts.allowEmptyDom && state === 'ok') {
          expect(c?.innerHTML.length ?? 0, '정상인데 DOM 이 비었다').toBeGreaterThan(0);
        }
      });
    }
  });
}

// ───────────────────────── 가짜 API ─────────────────────────

const api = {
  getMyContracts: vi.fn(), getMyPurchases: vi.fn(), getMyRequests: vi.fn(),
  getPartnerAccounts: vi.fn(), getPartnerAuditLog: vi.fn(),
  getMyLeads: vi.fn(),
  getPartnerRequests: vi.fn(),
  getAllContracts: vi.fn(), getPurchasesForContracts: vi.fn(),
};

vi.mock('@/lib/partnerPortalContracts', () => ({
  getMyContracts: (...a: unknown[]) => api.getMyContracts(...a),
  getMyPurchases: (...a: unknown[]) => api.getMyPurchases(...a),
  getMyRequests: (...a: unknown[]) => api.getMyRequests(...a),
  sendPartnerRequest: vi.fn(),
}));
vi.mock('@/lib/partnerAccounts', async () => {
  const real = await vi.importActual<typeof import('../lib/partnerAccounts')>('../lib/partnerAccounts');
  return { ...real,
    getPartnerAccounts: (...a: unknown[]) => api.getPartnerAccounts(...a),
    getPartnerAuditLog: (...a: unknown[]) => api.getPartnerAuditLog(...a),
    callPartnerAccounts: vi.fn() };
});
vi.mock('@/lib/partnerPortalLeads', async () => {
  const real = await vi.importActual<typeof import('../lib/partnerPortalLeads')>('../lib/partnerPortalLeads');
  return { ...real,
    getMyLeads: (...a: unknown[]) => api.getMyLeads(...a),
    createLead: vi.fn(), recordContact: vi.fn() };
});
vi.mock('@/lib/partnerContractsApi', async () => {
  const real = await vi.importActual<typeof import('../lib/partnerContractsApi')>('../lib/partnerContractsApi');
  return { ...real,
    getPartnerRequests: (...a: unknown[]) => api.getPartnerRequests(...a),
    getAllContracts: (...a: unknown[]) => api.getAllContracts(...a),
    getPurchasesForContracts: (...a: unknown[]) => api.getPurchasesForContracts(...a),
    markRequestHandled: vi.fn() };
});

/** 상태에 맞는 응답을 모든 가짜에 꽂는다 */
function feed(state: 'pending' | 'empty' | 'failed' | 'ok', okValue: unknown = []) {
  for (const k of Object.keys(api) as (keyof typeof api)[]) {
    api[k].mockReset();
    if (state === 'pending') api[k].mockImplementation(PENDING);
    else if (state === 'failed') api[k].mockRejectedValue(new Error('network'));
    else if (state === 'empty') api[k].mockResolvedValue([]);
    else api[k].mockResolvedValue(okValue);
  }
}

// ───────────────────────── 포털 구역 ─────────────────────────

import PortalContracts from '../components/partner-portal/PortalContracts';
import PortalAccounts from '../components/partner-portal/PortalAccounts';
import PortalLeads from '../components/partner-portal/PortalLeads';
import PartnerRequests from '../components/partners/PartnerRequests';
import ReceivablesSummary from '../components/partners/ReceivablesSummary';
import SettlementStatus from '../components/partners/SettlementStatus';

fourStates('PortalContracts', s => feed(s), () => (
  <PortalContracts partnerId="p1" locale="en" licenses={[]} canRequest />
), { allowEmptyDom: true });   // 계약이 없으면 통째로 안 보이는 것이 정상

fourStates('PortalAccounts', s => feed(s), () => (
  <PortalAccounts partnerId="p1" locale="en" myId="u1" isPartnerAdmin />
), { allowEmptyDom: true });

fourStates('PortalLeads', s => feed(s), () => (
  <PortalLeads locale="en" country="TR" role="partner_member" />
));

fourStates('PartnerRequests', s => feed(s), () => (
  <PartnerRequests adminId="u1" partnerNames={new Map()} />
), { allowEmptyDom: true });

fourStates('ReceivablesSummary', s => feed(s), () => (
  <ReceivablesSummary partnerNames={new Map()} />
), { allowEmptyDom: true });

// ───────────────────────── SettlementStatus (authedFetch 직접) ─────────────────────────

const authedFetch = vi.fn();
vi.mock('@/lib/authedFetch', () => ({ authedFetch: (...a: unknown[]) => authedFetch(...a) }));

fourStates('SettlementStatus', s => {
  authedFetch.mockReset();
  if (s === 'pending') authedFetch.mockImplementation(PENDING);
  else if (s === 'failed') authedFetch.mockRejectedValue(new Error('network'));
  else if (s === 'empty') authedFetch.mockResolvedValue({ ok: true, json: async () => [] });
  else authedFetch.mockResolvedValue({ ok: true, json: async () => [] });
}, () => <SettlementStatus partnerNames={new Map()} />, { allowEmptyDom: true });

// ───────────────────────── 마법사 ─────────────────────────

import PartnerOnboardingWizard from '../components/partners/PartnerOnboardingWizard';

describe('PartnerOnboardingWizard', () => {
  it('빈 상태로 열어도 터지지 않는다', async () => {
    const c = await mount(
      <PartnerOnboardingWizard initial={null} onClose={vi.fn()} onSaved={vi.fn()}
        save={vi.fn().mockResolvedValue('p1')} />);
    expect(renderCrash()).toBeNull();
    expect(c).toBeTruthy();
  });

  it('**빈 객체로 이어 써도** 터지지 않는다 (NULL 투성이 행)', async () => {
    await mount(
      <PartnerOnboardingWizard initial={{}} onClose={vi.fn()} onSaved={vi.fn()}
        save={vi.fn()} />);
    expect(renderCrash()).toBeNull();
  });

  it('칸이 전부 null 인 행으로도 터지지 않는다', async () => {
    await mount(
      <PartnerOnboardingWizard
        initial={{ name: null, country: null, locale: null, currency: null,
                   commission_rate: null, can_issue_licenses: null, notes: null }}
        onClose={vi.fn()} onSaved={vi.fn()} save={vi.fn()} />);
    expect(renderCrash()).toBeNull();
  });
});

// ───────────────────────── 이 시험이 진짜 잡는지 ─────────────────────────

describe('이 시험이 **진짜 렌더 예외를 잡는가**', () => {
  function Boom(): ReactElement {
    const x = null as unknown as { id: string };
    return <div>{x.id}</div>;          // 흰 화면을 만드는 바로 그 모양
  }

  it('일부러 터뜨리면 **잡힌다**', async () => {
    try { await mount(<Boom />); } catch { /* 렌더 예외는 여기로도 온다 */ }
    expect(renderCrash(), '시험이 렌더 예외를 못 잡고 있다').not.toBeNull();
  });

  it('정상 컴포넌트는 조용하다', async () => {
    await mount(<div>ok</div>);
    expect(renderCrash()).toBeNull();
  });
});

// ───────────────────────── 큰 화면 두 개 ─────────────────────────
//
// `Leads` 와 `Partners` 는 import 가 각각 28·41개라 가짜를 다 꽂기 어렵다.
// 그래서 **데이터 모듈만** 가짜로 두고 마운트해 본다. 여기서 터지면 그게 곧
// 운영에서 터지는 것이다(이번 사고가 정확히 그 모양이었다).

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    userProfile: { id: 'u1', partner_id: null, role: 'admin' },
    canEdit: true, isAdmin: true, canManageLicenses: true, canEditPartnerDeals: true,
    canIssueLicenses: true, partnerLocale: 'ko', partnerCurrency: 'KRW', partnerCountry: 'KR',
  }),
}));

const leadsApi = { getLeads: vi.fn(), getActivities: vi.fn(), getCcLinks: vi.fn() };
vi.mock('@/lib/leadsApi', async () => {
  const real = await vi.importActual<typeof import('../lib/leadsApi')>('../lib/leadsApi');
  return { ...real,
    getLeads: () => leadsApi.getLeads(),
    getActivitiesFor: () => leadsApi.getActivities(),
    getCcLinksFor: () => leadsApi.getCcLinks() };
});

describe('Leads 페이지', () => {
  for (const state of ['pending', 'empty', 'failed', 'ok'] as const) {
    it(`${state} — 렌더 중 터지지 않는다`, async () => {
      leadsApi.getLeads.mockReset();
      if (state === 'pending') leadsApi.getLeads.mockImplementation(PENDING);
      else if (state === 'failed') leadsApi.getLeads.mockRejectedValue(new Error('x'));
      else if (state === 'empty') leadsApi.getLeads.mockResolvedValue([]);
      else leadsApi.getLeads.mockResolvedValue([
        { id: 'l1', name: '홍길동', school_name: 'A 학교', status: '신규',
          email: 'a@b.com', market: 'KR', created_at: '2026-11-01T00:00:00Z' },
        // **파트너가 넣은 리드** — 칩이 그려진다
        { id: 'l2', name: 'B', school_name: 'B 학교', status: '신규',
          partner_id: 'p1', partner_claimed_at: '2026-11-01T00:00:00Z',
          contact_owner: 'end_user', created_at: '2026-11-01T00:00:00Z' },
        // **칸이 비어 있는 리드** — 옛 자료가 이렇게 생겼다
        { id: 'l3' },
      ]);

      const { default: Leads } = await import('../pages/Leads');
      let thrown: unknown = null;
      let c: HTMLElement | null = null;
      try { c = await mount(<Leads />); } catch (e) { thrown = e; }
      expect(thrown, `마운트가 던졌다: ${String(thrown)}`).toBeNull();
      const crash = renderCrash();
      expect(crash, `렌더 예외:\n${crash}`).toBeNull();
      // ⚠️ **목록 줄까지 실제로 그려졌는지** 본다. 안 그리면 이 시험은
      //    "빈 화면이 안 터진다"만 보는 셈이라 아무것도 지키지 못한다.
      //    기본 탭이 "오늘 할 팔로업"이라 줄이 비어 있다 — **전체 탭으로 바꾼다.**
      if (state === 'ok') {
        await waitFor(() => expect(c!.textContent ?? '').toContain('전체 3건'));
        // Radix 탭은 글자가 아니라 **버튼**을 눌러야 바뀐다
        const tab = screen.getByRole('tab', { name: /전체 \(가능성순\)/ });
        fireEvent.mouseDown(tab);
        fireEvent.click(tab);
        await new Promise(r => setTimeout(r, 30));
        await waitFor(() => expect(c!.textContent ?? '').toContain('A 학교'));
        expect(c!.textContent).toContain('B 학교');   // 파트너 리드 줄(칩이 그려진다)
        // 렌더 예외는 줄을 그린 **뒤에** 다시 본다
        expect(renderCrash(), `줄을 그리다 터졌다:\n${renderCrash()}`).toBeNull();
      }
    });
  }
});

describe('Partners 페이지 (관리자)', () => {
  for (const state of ['pending', 'empty', 'failed', 'ok'] as const) {
    it(`${state} — 렌더 중 터지지 않는다`, async () => {
      // 이 화면은 `authedFetch` 로 여러 표를 직접 읽는다 — 그것만 가짜로 둔다
      authedFetch.mockReset();
      if (state === 'pending') authedFetch.mockImplementation(PENDING);
      else if (state === 'failed') authedFetch.mockRejectedValue(new Error('network'));
      else if (state === 'empty') {
        authedFetch.mockResolvedValue({ ok: true, json: async () => [] });
      } else {
        authedFetch.mockResolvedValue({ ok: true, json: async () => ([
          { id: 'p1', name: '시험 파트너', status: 'active', commission_rate: 15,
            can_issue_licenses: true, locale: 'en', currency: 'USD', country: 'TR',
            created_at: '2026-11-01T00:00:00Z' },
          // **작성 중(마법사)** 파트너 — 배지가 그려진다
          { id: 'p2', name: '작성 중', status: 'active',
            onboarding_status: 'draft', created_at: '2026-11-01T00:00:00Z' },
          // **칸이 비어 있는 파트너** — 옛 자료
          { id: 'p3', created_at: '2026-11-01T00:00:00Z' },
        ]) });
      }
      feed(state);

      const { default: Partners } = await import('../pages/Partners');
      let thrown: unknown = null;
      try { await mount(<Partners />); } catch (e) { thrown = e; }
      expect(thrown, `마운트가 던졌다: ${String(thrown)}`).toBeNull();
      const crash = renderCrash();
      expect(crash, `렌더 예외:\n${crash}`).toBeNull();
    });
  }
});

// ───────────────────────── /print 묶음 주문 ─────────────────────────
// 바구니는 localStorage 에서 읽어 첫 렌더부터 그린다. 저장값이 없거나·비었거나·깨졌거나
// 옛 모양이어도 화면이 터지면 안 된다(관리자 로그인 상태로 확인).
import Print from '../pages/Print';
import { PayStagesPanel } from '../components/print/PayStagesPanel';

// 결제 링크 주문 세 단계(결제요청 / 결제완료(제작대기) / 제작요청완료) — 서버 목록.
function feedStages(state: 'pending' | 'empty' | 'failed' | 'ok') {
  const okBody = {
    env: 'sandbox', creditBalance: 50000,
    requested: [{ orderRef: 'MD1', status: 'PAYMENT_REQUESTED', names: '가', books: 1, totalAmount: 25300, createdAt: '2026-12-07T00:00:00Z' }],
    waiting: [
      { orderRef: 'MD2', status: 'AWAITING_PRODUCTION', names: '나', books: 1, totalAmount: 25300, recipientName: '홍', paidAt: '2026-12-08T00:00:00Z' },
      { orderRef: 'MD3', status: 'BOOKS_READY', names: '다·라', books: 2, totalAmount: 54700,
        creditNeeded: 36210, creditBalance: 1000, creditSufficient: false },
      // 칸이 빠진 행
      { orderRef: 'MD4' },
    ],
    done: [{ orderRef: 'MD5', status: 'SHIPPED', names: '마', books: 1, totalAmount: 25300, vendorCost: 15400, trackingNumber: '123' }],
  };
  vi.stubGlobal('fetch', vi.fn(() => {
    if (state === 'pending') return PENDING();
    if (state === 'failed') return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: '처리 중 오류' }) });
    if (state === 'empty') return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    return Promise.resolve({ ok: true, status: 200, json: async () => okBody });
  }));
}

fourStates('PayStagesPanel (세 단계)', state => feedStages(state), () => <PayStagesPanel adminTicket="x" />);

it('PayStagesPanel — 할 일이 있으면 제작대기 탭부터 열고 단계별 버튼을 그린다', async () => {
  feedStages('ok');
  const container = await mount(<PayStagesPanel adminTicket="x" />);
  await waitFor(() => expect(container.textContent ?? '').toContain('결제완료(제작대기) 3'));
  const text = container.textContent ?? '';
  expect(text).toContain('결제요청 1');
  expect(text).toContain('제작요청완료 1');
  expect(text).toContain('제작 요청');          // MD2 — 아직 스위트북에 안 올림
  expect(text).toContain('책 올림');            // MD3 — 올림
  expect(text).toContain('충전금이 모자랍니다'); // MD3 — 잔액 부족
  expect(text).toContain('차익');
  expect(renderCrash(), `렌더 예외:\n${renderCrash()}`).toBeNull();
});

// 제작 요청 확인 창 — 배송지·결제 내역·충전금. 칸이 빠진 응답에도 터지지 않아야 한다.
import { ProductionDialog } from '../components/print/ProductionDialog';

function feedDetail(state: 'pending' | 'empty' | 'failed' | 'ok', over: Record<string, unknown> = {}) {
  const okBody = {
    orderRef: 'MD261208-Y5M7', status: 'AWAITING_PRODUCTION', names: '이서연·박지후', books: 2, totalAmount: 56900,
    recipientName: '홍길동', recipientPhone: '010-1111-2222', paidAt: '2026-12-08T05:44:00Z',
    postalCode: '34000', address1: '대전 유성구 대학로 1', address2: '101호', memo: '문 앞',
    productAmount: 53900, shippingFee: 3000, env: 'live', credit: { balance: 40370, env: 'live' }, estimatedCost: 39070,
    volumes: [{ name: '이서연', volume: 1, pages: 50, price: 27500 }, { name: '박지후', volume: 1, pages: 60, price: 26400 }],
    ...over,
  };
  vi.stubGlobal('fetch', vi.fn(() => {
    if (state === 'pending') return PENDING();
    if (state === 'failed') return Promise.resolve({ ok: false, status: 409, json: async () => ({ error: '이미 다음 단계로 넘어간 주문입니다.' }) });
    if (state === 'empty') return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    return Promise.resolve({ ok: true, status: 200, json: async () => okBody });
  }));
}

const noop = () => {};
fourStates('ProductionDialog (제작 요청 확인)', state => feedDetail(state),
  () => <ProductionDialog adminTicket="x" orderRef="MD261208-Y5M7" onClose={noop} onChanged={noop} />,
  { allowEmptyDom: true });   // Dialog 는 body 포털에 그린다

it('ProductionDialog — 배송지·결제 내역·충전금을 보여 주고 [제작 요청] 버튼', async () => {
  feedDetail('ok');
  await mount(<ProductionDialog adminTicket="x" orderRef="MD261208-Y5M7" onClose={noop} onChanged={noop} />);
  await waitFor(() => expect(document.body.textContent ?? '').toContain('대전 유성구 대학로 1'));
  const text = document.body.textContent ?? '';
  for (const s of ['홍길동', '010-1111-2222', '문 앞', '56,900원', '40,370원', '제작 주문 넣기',
    '원가 (충전금 차감)', '39,070원', '17,830원']) expect(text).toContain(s);
  expect(text).not.toContain('테스트 환경');
  expect(text).not.toContain('충전이 필요합니다');
});

it('ProductionDialog — 책을 올렸고 충전금이 모자라면 경고하고 [주문 넣기]를 막는다', async () => {
  feedDetail('ok', { status: 'BOOKS_READY', creditNeeded: 36210, creditBalance: 1000, creditSufficient: false,
    credit: { balance: 1000, env: 'live' } });
  await mount(<ProductionDialog adminTicket="x" orderRef="MD261208-Y5M7" onClose={noop} onChanged={noop} />);
  await waitFor(() => expect(document.body.textContent ?? '').toContain('충전금이 모자랍니다'));
  expect(document.body.textContent ?? '').toContain('36,210원');
  const btn = screen.getByRole('button', { name: /제작 주문 넣기/ });
  expect((btn as HTMLButtonElement).disabled).toBe(true);
});

it('ProductionDialog — 충전금 조회가 실패하면 이유를, 잔액이 예상 원가보다 적으면 충전 필요액을 보여 준다', async () => {
  feedDetail('ok', { credit: { balance: null, env: null, error: '스위트북 API 키가 운영(live) 키가 아닙니다.' } });
  await mount(<ProductionDialog adminTicket="x" orderRef="MD261208-Y5M7" onClose={noop} onChanged={noop} />);
  await waitFor(() => expect(document.body.textContent ?? '').toContain('운영(live) 키가 아닙니다'));
});

it('ProductionDialog — 잔액이 예상 원가보다 적으면 충전 필요액', async () => {
  feedDetail('ok', { credit: { balance: 9070, env: 'live' } });
  await mount(<ProductionDialog adminTicket="x" orderRef="MD261208-Y5M7" onClose={noop} onChanged={noop} />);
  await waitFor(() => expect(document.body.textContent ?? '').toContain('30,000원 이상 충전'));
  expect((screen.getByRole('button', { name: /제작 주문 넣기/ }) as HTMLButtonElement).disabled).toBe(true);
});

it('ProductionDialog — 테스트 환경이면 주의 표시', async () => {
  feedDetail('ok', { env: 'sandbox', credit: { balance: 40370, env: 'test' } });
  await mount(<ProductionDialog adminTicket="x" orderRef="MD261208-Y5M7" onClose={noop} onChanged={noop} />);
  await waitFor(() => expect(document.body.textContent ?? '').toContain('테스트 환경입니다'));
});

// [결제완료 처리] 창 — 계좌이체 등 카드가 아닌 결제를 직원이 넘긴다.
import { MarkPaidDialog } from '../components/print/MarkPaidDialog';
import type { PayLinkOrder } from '@/lib/print';

const PAYING = { orderRef: 'MD261208-ABCD', status: 'PAYMENT_REQUESTED', names: '가', books: 1, totalAmount: 25300 } as unknown as PayLinkOrder;
fourStates('MarkPaidDialog (결제완료 처리)', state => feedStages(state),
  () => <MarkPaidDialog adminTicket="x" order={{ ...PAYING }} onClose={noop} onDone={noop} />,
  { allowEmptyDom: true });

it('MarkPaidDialog — 배송지를 넣어야 버튼이 열리고, 누르면 markpaid 로 보낸다', async () => {
  const fetchMock = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, orderRef: PAYING.orderRef }) }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('confirm', () => true);
  // 우편번호 창 대신 바로 결과를 준다
  (window as unknown as { daum: unknown }).daum = {
    Postcode: class { constructor(private o: { oncomplete: (d: { zonecode: string; address: string }) => void }) {}
      open() { this.o.oncomplete({ zonecode: '34000', address: '대전 유성구 대학로 1' }); } },
  };
  const done = vi.fn();
  await mount(<MarkPaidDialog adminTicket="x" order={{ ...PAYING }} onClose={noop} onDone={done} />);
  const btn = () => screen.getByRole('button', { name: /^결제완료 처리$/ }) as HTMLButtonElement;
  expect(document.body.textContent ?? '').toContain('25,300원');
  expect(btn().disabled).toBe(true);
  fireEvent.change(screen.getByPlaceholderText('받는 분 *'), { target: { value: '홍길동' } });
  fireEvent.change(screen.getByPlaceholderText('연락처 *'), { target: { value: '01011112222' } });
  fireEvent.click(screen.getByRole('button', { name: /주소 찾기/ }));
  fireEvent.click(screen.getByRole('button', { name: '세금계산서' }));
  await waitFor(() => expect(btn().disabled).toBe(false));
  fireEvent.click(btn());
  await waitFor(() => expect(done).toHaveBeenCalled());
  const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
  expect(body).toMatchObject({ action: 'markpaid', orderRef: 'MD261208-ABCD', method: '세금계산서', notify: true,
    shipping: { recipientName: '홍길동', recipientPhone: '010-1111-2222', postalCode: '34000', address1: '대전 유성구 대학로 1' } });
  delete (window as unknown as { daum?: unknown }).daum;
});

it('PayStagesPanel — 결제요청 줄에 [결제완료 처리]', async () => {
  feedStages('ok');
  const container = await mount(<PayStagesPanel adminTicket="x" />);
  await waitFor(() => expect(container.textContent ?? '').toContain('결제요청 1'));
  fireEvent.mouseDown(screen.getByRole('tab', { name: /결제요청/ }));
  await waitFor(() => expect(screen.getAllByRole('button', { name: /결제완료 처리/ }).length).toBe(1));
});

fourStates('Print (묶음 바구니)', state => {
  localStorage.clear();
  localStorage.setItem('print_session', JSON.stringify({ token: 't', username: 'admin', name: '관리자', adminTicket: 'x', savedAt: Date.now() }));
  if (state === 'empty') localStorage.setItem('print_bundle', '[]');
  else if (state === 'failed') localStorage.setItem('print_bundle', '{깨진 값');
  else if (state === 'ok') {
    localStorage.setItem('print_bundle', JSON.stringify([
      { username: 'a', name: '가', includeSecret: true, env: 'sandbox', productTotal: 29000, shippingFee: 3000,
        addedAt: '2026-12-07T00:00:00Z', until: '2026-12-05',
        volumes: [{ volume: 1, from: '2026-03', to: '2026-12', pages: 120, blanks: 0, price: 29000,
          held: { path: 'a/1_inner.pdf', coverPath: 'a/1_cover.pdf', pages: 120, spec: 'S', title: 't', ref: 'r' } }] },
      // 칸이 빠진 옛 모양 — 이름·배송비 없음
      { username: 'b', productTotal: 20000,
        volumes: [{ volume: 1, from: '2026-01', to: '2026-02', pages: 50, blanks: 10, price: 20000,
          held: { path: 'b/1_inner.pdf', coverPath: 'b/1_cover.pdf', pages: 50, spec: 'S', title: 't', ref: 'r2' } }] },
    ]));
  }
  feedStages(state);
}, () => <Print />);

it('Print — 견적 기준일 칸(기본 오늘)과 바구니의 기준일', async () => {
  localStorage.clear();
  localStorage.setItem('print_session', JSON.stringify({ token: 't', username: 'admin', name: '관리자', adminTicket: 'x', savedAt: Date.now() }));
  localStorage.setItem('print_bundle', JSON.stringify([{ username: 'a', name: '가', includeSecret: true, productTotal: 29000,
    shippingFee: 3000, addedAt: '2026-12-07T00:00:00Z', until: '2026-12-05',
    volumes: [{ volume: 1, from: '2026-03', to: '2026-12', pages: 120, blanks: 0, price: 29000,
      held: { path: 'a/1_inner.pdf', coverPath: 'a/1_cover.pdf', pages: 120, spec: 'S', title: 't', ref: 'r' } }] }]));
  feedStages('empty');
  const c = await mount(<Print />);
  const input = screen.getByLabelText('견적 기준일') as HTMLInputElement;
  expect(input.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(c.textContent ?? '').toContain('2026-12-05까지');
});

// ───────────────────────── 결제 링크 (고객) ─────────────────────────
// 서버 응답이 오기 전·빈 값·실패·정상(칸이 빠진 사람 포함) 모두 화면이 터지면 안 된다.
import PrintPayLink, { PrintPayLinkComplete } from '../pages/PrintPayLink';

function feedFetch(state: 'pending' | 'empty' | 'failed' | 'ok') {
  const okBody = {
    orderRef: 'MD261207-ABCD', productAmount: 51700, shippingFee: 3000, totalAmount: 54700,
    expiresAt: 2000000000, createdAt: 1765000000, env: 'sandbox', paymentEnabled: false, paid: false,
    people: [
      { name: '이서연', includeSecret: true, volumes: [{ volume: 1, from: '2026-03', to: '2026-12', pages: 50, blanks: 30, price: 22000 }] },
      { name: '박지후', includeSecret: true, volumes: [] },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(() => {
    if (state === 'pending') return PENDING();
    if (state === 'failed') return Promise.resolve({ ok: false, status: 410, json: async () => ({ error: '결제 링크가 만료되었습니다.' }) });
    if (state === 'empty') return Promise.resolve({ ok: true, status: 200, json: async () => ({ people: [] }) });
    return Promise.resolve({ ok: true, status: 200, json: async () => okBody });
  }));
}

fourStates('PrintPayLink (고객 결제 링크)', state => {
  sessionStorage.clear();
  feedFetch(state);
  // mount() 의 MemoryRouter 는 주소창 ?t= 를 못 읽는다 — 결제창에서 돌아올 때 쓰는
  // '넘겨 둔 값' 으로 링크를 주어 실제 불러오기 경로를 탄다.
  sessionStorage.setItem('print_paylink_pending', JSON.stringify({ t: 'abc.def', name: '', shipping: {
    recipientName: '', recipientPhone: '', postalCode: '', address1: '' } }));
}, () => <PrintPayLink />);

it('PrintPayLink — 견적 기준일이 있으면 그날까지 쓴 일기라고 알린다', async () => {
  sessionStorage.clear();
  const body = {
    orderRef: 'MD261207-ABCD', productAmount: 22000, shippingFee: 3000, totalAmount: 25000,
    expiresAt: 0, createdAt: 1765000000, env: 'sandbox', paymentEnabled: false, paid: false,
    people: [{ name: '이서연', includeSecret: true, until: '2026-12-08',
      volumes: [{ volume: 1, from: '2026-03', to: '2026-12', pages: 50, blanks: 0, price: 22000 }] }],
  };
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, status: 200, json: async () => body })));
  sessionStorage.setItem('print_paylink_pending', JSON.stringify({ t: 'abc.def', name: '', shipping: {
    recipientName: '', recipientPhone: '', postalCode: '', address1: '' } }));
  const c = await mount(<PrintPayLink />);
  await waitFor(() => expect(c.textContent ?? '').toContain('2026년 12월 8일까지 쓴 일기로 만든 책'));
});

fourStates('PrintPayLinkComplete (결제 후)', state => {
  sessionStorage.clear();
  feedFetch(state);
  if (state !== 'empty') {
    sessionStorage.setItem('print_paylink_pending', JSON.stringify({
      t: 'abc.def', name: '이서연', shipping: { recipientName: '홍', recipientPhone: '010', postalCode: '1', address1: 'a' },
    }));
  }
}, () => <PrintPayLinkComplete />);

// ───────────────────────── /shop 주문조회 ─────────────────────────
// 스토어 주문과 일기책 주문(print_orders)을 한 목록으로. 한쪽이 실패해도 다른 쪽은 보인다.
import ShopOrderLookup from '../pages/ShopOrderLookup';

function feedLookup(state: 'pending' | 'empty' | 'failed' | 'ok') {
  const book = { order: { id: 0, order_id: 'MD261208-Y5M7', created_at: '2026-12-08T05:44:00Z', status: '결제완료',
    zipcode: '34000', address: '대전', subtotal: 53900, shipping_fee: 3000, discount: 0, total_amount: 56900 },
  items: [{ id: 1, order_id: 'MD261208-Y5M7', product_id: 'diary-book', product_name: '마음일기 일기책 (이서연님) 1권',
    qty: 1, unit_price: 27500, subtotal: 27500 }] };
  const shop = { order: { id: 9, order_id: 'SH1', created_at: '2026-12-01T00:00:00Z', status: '배송중',
    zipcode: '1', address: '서울', subtotal: 10000, shipping_fee: 0, discount: 0, total_amount: 10000 },
  items: [{ id: 3, order_id: 'SH1', product_id: 'p', product_name: '보드게임', qty: 1, unit_price: 10000, subtotal: 10000 }] };
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const isBook = String(url).includes('/api/print/paylink');
    if (state === 'pending') return PENDING();
    if (state === 'failed') return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'x' }) });
    if (state === 'empty') return Promise.resolve({ ok: true, status: 200, json: async () => ({}) });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ orders: [isBook ? book : shop] }) });
  }));
}

async function lookupAs(state: 'pending' | 'empty' | 'failed' | 'ok') {
  feedLookup(state);
  const c = await mount(<ShopOrderLookup />);
  fireEvent.change(screen.getByPlaceholderText('홍길동'), { target: { value: '홍길동' } });
  fireEvent.change(screen.getByPlaceholderText('010-0000-0000'), { target: { value: '01011112222' } });
  fireEvent.click(screen.getByRole('button', { name: /조회하기/ }));
  return c;
}

describe('ShopOrderLookup (일기책 주문 포함)', () => {
  for (const state of ['pending', 'empty', 'failed', 'ok'] as const) {
    it(`${state} — 조회해도 터지지 않는다`, async () => {
      await lookupAs(state);
      if (state === 'empty' || state === 'failed') {
        await waitFor(() => expect(document.body.textContent ?? '').toContain('주문 내역이 없습니다'));
      }
      expect(renderCrash(), `렌더 예외:\n${renderCrash()}`).toBeNull();
    });
  }

  it('스토어 주문과 일기책 주문이 최근 것부터 함께 보인다', async () => {
    const c = await lookupAs('ok');
    await waitFor(() => expect(c.textContent ?? '').toContain('2건의 주문'));
    const text = c.textContent ?? '';
    expect(text.indexOf('마음일기 일기책')).toBeLessThan(text.indexOf('보드게임'));
    expect(text).toContain('56,900원');
  });
});
