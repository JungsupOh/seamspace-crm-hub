// 결제 링크 — 고객이 받은 링크로 일기책 내역을 보고, 배송지를 넣고, 결제한다.
//
//   /shop/print/pay?t=…           내역 확인 · 배송지 · 결제
//   /shop/print/pay/complete      토스 successUrl — 여기서 승인·주문을 넣는다
//
// 관리자가 /print 에서 만든 PDF 는 우리 저장소에 보관돼 있다. 결제가 승인되기 직전에
// 서버가 그 PDF 를 인쇄 업체(스위트북)에 올리고, 승인 뒤 주문한다(api/print/paylink.py).
// 링크에는 금액·책이 서명돼 있어 화면에서 바꿀 수 없다.
//
// 토스 orderId 는 링크의 주문번호 그대로다 — 같은 링크로 두 번 결제되지 않는다.

import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertTriangle, BookOpen, CheckCircle2, Loader2, Package, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatPhone } from '@/lib/utils';
import {
  formatWon, formatYm, placePayLink, viewPayLink,
  type PayLinkOrderResult, type PayLinkView, type ShippingInput,
} from '@/lib/print';

const TOSS_CLIENT_KEY = import.meta.env.VITE_TOSS_CLIENT_KEY ?? '';

/** 결제창을 거치면 페이지가 새로 뜬다. 완료 페이지가 주문을 마저 넣도록 넘겨 둔다. */
export const PAYLINK_PENDING_KEY = 'print_paylink_pending';

interface Pending { t: string; shipping: ShippingInput; name: string }

type TossWindow = Window & {
  TossPayments?: (key: string) => {
    requestPayment: (method: string, opts: Record<string, unknown>) => Promise<void>;
  };
};

const EMPTY_SHIPPING: ShippingInput = {
  recipientName: '', recipientPhone: '', postalCode: '', address1: '', address2: '', memo: '',
};

function readPending(): Pending | null {
  try {
    const raw = sessionStorage.getItem(PAYLINK_PENDING_KEY);
    return raw ? (JSON.parse(raw) as Pending) : null;
  } catch {
    return null;
  }
}

function fmtDate(epochSec: number) {
  return epochSec ? new Date(epochSec * 1000).toLocaleDateString('ko-KR') : '';
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 to-white flex flex-col">
      <header className="border-b bg-white/80 backdrop-blur">
        <div className="max-w-2xl mx-auto px-4 py-3 flex items-center gap-2.5">
          <img src="/logo2.png" alt="Seamspace" className="h-7 w-auto" />
          <span className="font-semibold text-sm">마음일기 일기책 주문</span>
        </div>
      </header>
      <main className="flex-1 max-w-2xl mx-auto px-4 py-8 w-full space-y-5">{children}</main>
      <p className="text-center text-[11px] text-muted-foreground pb-6">고객센터 042-864-5566</p>
    </div>
  );
}

/** 주문 내역 표 — 결제 전 화면과 완료 화면이 같이 쓴다 */
function OrderLines({ people }: { people: PayLinkView['people'] }) {
  return (
    <div className="rounded-xl border divide-y text-sm">
      {people.map((p, i) => (
        <div key={i} className="px-4 py-3">
          <p className="font-medium">{p.name}</p>
          {p.volumes.map(v => (
            <div key={v.volume} className="flex items-center justify-between text-xs text-muted-foreground mt-0.5">
              <span>
                {p.volumes.length > 1 && <b className="mr-1.5">{v.volume}권</b>}
                {formatYm(v.from)}{v.from !== v.to && ` ~ ${formatYm(v.to)}`}
              </span>
              <span className="tabular-nums">
                {v.pages}페이지{v.blanks > 0 && ` (빈 종이 ${v.blanks}면)`}
                {v.price != null && <span className="ml-3 text-foreground">{formatWon(v.price)}</span>}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function Problem({ title, message }: { title: string; message: string }) {
  return (
    <div className="bg-white rounded-2xl border shadow-sm p-8 text-center space-y-4">
      <AlertTriangle className="h-12 w-12 mx-auto text-amber-500" />
      <h1 className="text-xl font-bold">{title}</h1>
      <p className="text-sm text-muted-foreground whitespace-pre-line">{message}</p>
    </div>
  );
}

function Done({ order, name }: { order: PayLinkOrderResult; name?: string }) {
  return (
    <div className="bg-white rounded-2xl border shadow-sm p-8 text-center space-y-5">
      <CheckCircle2 className="h-14 w-14 mx-auto text-teal-500" />
      <h1 className="text-2xl font-bold">결제가 완료되었습니다</h1>
      <p className="text-sm text-muted-foreground">
        {name && <b>{name}</b>}{name && '님의 '}일기책 주문이 접수되었습니다.
        <span className="block mt-1">제작이 시작되면 카카오 알림톡으로 알려 드립니다.</span>
      </p>
      <div className="text-left space-y-2">
        <div className="flex justify-between text-sm px-1">
          <span className="text-muted-foreground">주문번호</span>
          <span className="font-mono font-medium">{order.orderRef}</span>
        </div>
        <OrderLines people={order.people} />
        <div className="flex justify-between px-1 pt-1 font-semibold text-sm">
          <span>결제 금액</span>
          <span className="tabular-nums">{formatWon(order.totalAmount)}</span>
        </div>
      </div>
      {!order.paid && (
        <p className="text-xs text-amber-800 bg-amber-50 rounded-lg p-2">테스트 주문입니다. 결제되지 않았고 실제로 제작되지 않습니다.</p>
      )}
      <p className="text-xs text-muted-foreground flex items-center justify-center gap-1.5">
        <Package className="h-3.5 w-3.5" />제작·배송에 영업일 기준 약 10일이 걸립니다
      </p>
      {order.receiptUrl && (
        <a href={order.receiptUrl} target="_blank" rel="noreferrer" className="text-xs text-primary hover:underline block">
          영수증 보기
        </a>
      )}
    </div>
  );
}

export default function PrintPayLink() {
  const [params] = useSearchParams();
  // 결제창에서 실패·취소로 돌아오면 t 가 없을 수 있다 — 넘겨 둔 값에서 되찾는다.
  const t = params.get('t') || readPending()?.t || '';
  const failMessage = params.get('message');

  const [view, setView] = useState<PayLinkView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [shipping, setShipping] = useState<ShippingInput>(() => readPending()?.shipping ?? EMPTY_SHIPPING);
  const [placing, setPlacing] = useState(false);
  const [done, setDone] = useState<PayLinkOrderResult | null>(null);
  const detailRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!t) {
      setLoadError('결제 링크가 올바르지 않습니다. 받은 링크를 다시 확인해 주세요.');
      return;
    }
    let alive = true;
    viewPayLink(t)
      .then(v => {
        if (!alive) return;
        // 응답 모양이 다르면(배포가 엇갈린 순간 등) 금액 칸에서 화면이 터진다. 열지 않고 알린다.
        if (!v || typeof v.totalAmount !== 'number' || !Array.isArray(v.people) || !v.people.length) {
          setLoadError('주문 내용을 읽지 못했습니다. 잠시 뒤 다시 열어 주세요.');
          return;
        }
        setView({ ...v, people: v.people.map(p => ({ ...p, volumes: Array.isArray(p.volumes) ? p.volumes : [] })) });
      })
      .catch(e => { if (alive) setLoadError(e instanceof Error ? e.message : '결제 링크를 열지 못했습니다.'); });
    return () => { alive = false; };
  }, [t]);

  useEffect(() => {
    if (failMessage) toast.error(failMessage);
  }, [failMessage]);

  function openPostcode() {
    const w = window as unknown as {
      daum?: { Postcode?: new (o: { oncomplete: (d: { zonecode: string; address: string }) => void }) => { open: () => void } };
    };
    if (!w.daum?.Postcode) {
      const script = document.createElement('script');
      script.src = '//t1.daumcdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
      script.onload = () => openPostcode();
      document.head.appendChild(script);
      return;
    }
    new w.daum.Postcode({
      oncomplete: d => {
        setShipping(p => ({ ...p, postalCode: d.zonecode, address1: d.address }));
        setTimeout(() => detailRef.current?.focus(), 50);
      },
    }).open();
  }

  const shippingReady = !!(shipping.recipientName.trim() && shipping.recipientPhone.trim()
    && shipping.postalCode.trim() && shipping.address1.trim());

  async function pay() {
    if (!view || !shippingReady) return;
    setPlacing(true);
    const names = view.people.map(p => p.name).join('·');
    try {
      // 테스트(Sandbox) — 결제 없이 바로 주문을 넣는다.
      if (!view.paymentEnabled) {
        const res = await placePayLink({ t, shipping });
        setDone(res);
        return;
      }
      if (!TOSS_CLIENT_KEY) {
        toast.error('결제 설정이 없습니다. 고객센터로 문의해 주세요.');
        return;
      }
      sessionStorage.setItem(PAYLINK_PENDING_KEY, JSON.stringify({ t, shipping, name: names } satisfies Pending));
      if (!(window as TossWindow).TossPayments) {
        const script = document.createElement('script');
        script.src = 'https://js.tosspayments.com/v1';
        await new Promise((resolve, reject) => {
          script.onload = resolve; script.onerror = reject; document.head.appendChild(script);
        });
      }
      const books = view.people.reduce((n, p) => n + p.volumes.length, 0);
      await (window as TossWindow).TossPayments!(TOSS_CLIENT_KEY).requestPayment('카드', {
        amount: view.totalAmount,
        orderId: view.orderRef,         // 링크 주문번호 그대로 — 두 번 결제되지 않는다
        orderName: `마음일기 일기책 ${books}권`,
        customerName: shipping.recipientName,
        customerMobilePhone: shipping.recipientPhone.replace(/\D/g, ''),
        successUrl: `${window.location.origin}/shop/print/pay/complete`,
        failUrl: `${window.location.origin}/shop/print/pay`,
      });
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code !== 'USER_CANCEL') {
        toast.error(e instanceof Error ? e.message : '주문에 실패했습니다.', { duration: 20000 });
      }
    } finally {
      setPlacing(false);
    }
  }

  if (done) return <Shell><Done order={done} name={view?.people.map(p => p.name).join('·')} /></Shell>;
  if (loadError) return <Shell><Problem title="링크를 열 수 없습니다" message={loadError} /></Shell>;
  if (!view) {
    return (
      <Shell>
        <div className="py-16 flex flex-col items-center gap-3">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">주문 내용을 불러오고 있습니다…</p>
        </div>
      </Shell>
    );
  }
  if (view.paid) {
    return (
      <Shell>
        <div className="bg-white rounded-2xl border shadow-sm p-8 text-center space-y-4">
          <CheckCircle2 className="h-12 w-12 mx-auto text-teal-500" />
          <h1 className="text-xl font-bold">이미 결제·주문이 완료된 링크입니다</h1>
          <p className="text-sm text-muted-foreground">주문번호 <span className="font-mono">{view.orderRef}</span></p>
          <OrderLines people={view.people} />
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      {!view.paymentEnabled && (
        <p className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-xs text-amber-800">
          테스트 링크입니다. 결제 없이 주문만 접수되고 실제로 제작되지 않습니다.
        </p>
      )}

      <section className="bg-white rounded-2xl border shadow-sm p-5 space-y-4">
        <p className="font-semibold flex items-center gap-2"><BookOpen className="h-4 w-4" />주문 내용</p>
        <OrderLines people={view.people} />
        <div className="space-y-1 text-sm">
          <div className="flex justify-between text-muted-foreground">
            <span>상품 금액</span><span className="tabular-nums">{formatWon(view.productAmount)}</span>
          </div>
          <div className="flex justify-between text-muted-foreground">
            <span>배송비</span><span className="tabular-nums">{formatWon(view.shippingFee)}</span>
          </div>
          <div className="flex justify-between font-bold text-base pt-1 border-t">
            <span>결제 금액</span><span className="tabular-nums">{formatWon(view.totalAmount)}</span>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">
          {view.createdAt > 0 && <>{fmtDate(view.createdAt)}까지 쓴 일기로 만든 책입니다. 그 뒤에 쓴 일기는 들어가지 않습니다. </>}
          {view.expiresAt > 0 && <>이 링크는 {fmtDate(view.expiresAt)}까지 결제할 수 있습니다.</>}
        </p>
      </section>

      <section className="bg-white rounded-2xl border shadow-sm p-5 space-y-3">
        <p className="font-semibold">배송지</p>
        <div className="grid grid-cols-2 gap-2">
          <Input placeholder="받는 분 *" value={shipping.recipientName}
            onChange={e => setShipping(p => ({ ...p, recipientName: e.target.value }))} />
          <Input placeholder="연락처 *" inputMode="numeric" value={shipping.recipientPhone}
            onChange={e => setShipping(p => ({ ...p, recipientPhone: formatPhone(e.target.value) }))} />
        </div>
        <div className="flex gap-2">
          <Input placeholder="우편번호 *" value={shipping.postalCode} readOnly onClick={openPostcode}
            className="w-32 cursor-pointer bg-muted/40" />
          <Button type="button" variant="outline" onClick={openPostcode}>
            <Search className="h-4 w-4 mr-1.5" />우편번호 찾기
          </Button>
        </div>
        <Input placeholder="주소 * (우편번호 찾기로 입력)" value={shipping.address1} readOnly onClick={openPostcode}
          className="cursor-pointer bg-muted/40" />
        <Input ref={detailRef} placeholder="상세주소 (동·호수)" value={shipping.address2 ?? ''}
          onChange={e => setShipping(p => ({ ...p, address2: e.target.value }))} />
        <Input placeholder="배송 메모 (선택)" value={shipping.memo ?? ''}
          onChange={e => setShipping(p => ({ ...p, memo: e.target.value }))} />
        <p className="text-[11px] text-muted-foreground">제작 진행·배송 안내가 이 연락처로 카카오 알림톡으로 갑니다.</p>
      </section>

      <Button className="w-full h-12 text-base" onClick={() => void pay()} disabled={placing || !shippingReady}>
        {placing
          ? <><Loader2 className="h-4 w-4 animate-spin mr-2" />처리 중…</>
          : view.paymentEnabled ? <>{formatWon(view.totalAmount)} 결제하기</> : <>테스트 주문하기</>}
      </Button>
      <p className="text-[11px] text-muted-foreground text-center">
        결제 후에는 제작 준비가 시작되어 주문을 바꾸거나 취소하기 어렵습니다. 내용과 배송지를 확인해 주세요.
      </p>
    </Shell>
  );
}

/** 토스 결제 성공 후 돌아오는 곳 — 승인·주문을 여기서 넣는다(승인 → 주문 순서). */
export function PrintPayLinkComplete() {
  const [params] = useSearchParams();
  const [order, setOrder] = useState<PayLinkOrderResult | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;          // 승인은 한 번만. StrictMode 재실행 방지.
    const paymentKey = params.get('paymentKey');
    const orderId = params.get('orderId');
    const amount = params.get('amount');
    const pending = readPending();
    if (!paymentKey || !orderId || !pending) {
      setError('주문 정보를 찾을 수 없습니다. 이미 처리된 주문일 수 있습니다.\n받은 결제 링크를 다시 열면 상태를 볼 수 있습니다.');
      return;
    }
    setName(pending.name);
    void (async () => {
      try {
        const res = await placePayLink({
          t: pending.t, shipping: pending.shipping, paymentKey, orderId, amount: Number(amount),
        });
        setOrder(res);
        sessionStorage.removeItem(PAYLINK_PENDING_KEY);
      } catch (e) {
        const msg = e instanceof Error ? e.message : '주문 처리에 실패했습니다.';
        setError(msg);
        // 결제는 됐는데 제작 접수가 안 된 경우 — 고객이 다시 결제하면 안 된다.
        setManual(/제작 접수|지연/.test(msg));
      }
    })();
  }, [params]);

  return (
    <Shell>
      {!order && !error && (
        <div className="py-16 flex flex-col items-center gap-3">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">주문을 접수하고 있습니다… 창을 닫지 마세요.</p>
        </div>
      )}
      {error && (
        <>
          <Problem title={manual ? '확인이 필요합니다' : '주문을 완료하지 못했습니다'} message={error} />
          {manual && (
            <p className="text-xs text-amber-800 bg-amber-50 rounded-lg p-3 text-center">
              <b>다시 결제하지 마세요.</b> 결제는 정상 처리되었습니다. 담당자가 확인 후 연락드립니다.
            </p>
          )}
        </>
      )}
      {order && <Done order={order} name={name} />}
      <div className="text-center">
        <Button asChild variant="outline"><Link to="/shop">스토어로 가기</Link></Button>
      </div>
    </Shell>
  );
}
