// /print 관리자 — 결제 링크 주문 세 단계
//
//   결제요청            링크를 보냈고 고객 결제 전. [링크 복사] [취소]
//                       카드 결제가 되면 자동으로 다음 단계. 계좌이체 등은 [결제완료 처리](MarkPaidDialog)
//   결제완료(제작대기)   고객 결제 끝. [제작 요청] → 확인 창(ProductionDialog)에서 배송지·결제 내역·
//                       충전금을 보고 책 올리기 → 충전금 확인·충전 → [주문 넣기]
//   제작요청완료         스위트북 주문이 들어갔다. 이후 상태는 스위트북 웹훅이 갱신한다
//
// 목록은 서버(print_orders)에서 읽는다 — 다른 직원·다른 PC 에서도 같은 목록이 보인다.
// 판매가(고객 결제액, 마진 포함) / 원가(스위트북 충전금 차감) / 차익을 함께 보여 준다.

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, Copy, Loader2, RefreshCw, Trash2, Upload } from 'lucide-react';
import { MarkPaidDialog } from './MarkPaidDialog';
import { ProductionDialog } from './ProductionDialog';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  cancelPayLink, formatWon, listPayLinkStages, payLinkUrl, payStageLabel, relinkPayLink,
  type PayLinkOrder, type PayLinkStages, type PayStage,
} from '@/lib/print';

interface Props {
  adminTicket: string | null;
  /** 바뀌면 다시 불러온다 — 링크를 새로 만든 직후 */
  refreshKey?: number;
  /** 관리자 표가 만료됐을 때 */
  onAuthError?: () => void;
}

function shortDate(iso: string | null) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' });
}

function errMsg(e: unknown, fallback: string) {
  return e instanceof Error ? e.message : fallback;
}

/** 판매가 · 원가 · 차익 한 줄 */
function Money({ o, cost }: { o: PayLinkOrder; cost: number | null | undefined }) {
  return (
    <span className="tabular">
      판매 {formatWon(o.totalAmount)}
      {cost != null && <> · 원가 {formatWon(cost)} · <span className="text-teal-700">차익 {formatWon(o.totalAmount - cost)}</span></>}
    </span>
  );
}

export function PayStagesPanel({ adminTicket, refreshKey = 0, onAuthError }: Props) {
  const [data, setData] = useState<PayLinkStages | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<PayStage | null>(null);
  const [opened, setOpened] = useState<string | null>(null);   // 제작 요청 확인 창
  const closeDialog = useCallback(() => setOpened(null), []);
  const [paying, setPaying] = useState<PayLinkOrder | null>(null);   // 결제완료 처리 창
  const closePaying = useCallback(() => setPaying(null), []);

  const load = useCallback(async () => {
    if (!adminTicket) return;
    setLoading(true);
    try {
      const res = await listPayLinkStages(adminTicket);
      // 응답 모양이 다르면 빈 목록으로 — 화면이 터지는 것보다 낫다. 줄마다 숫자 칸도 맞춘다.
      const rows = (x: unknown): PayLinkOrder[] => (Array.isArray(x) ? x : [])
        .filter(r => r && typeof r.orderRef === 'string')
        .map(r => ({ ...r, totalAmount: typeof r.totalAmount === 'number' ? r.totalAmount : 0,
          books: typeof r.books === 'number' ? r.books : 0, names: typeof r.names === 'string' ? r.names : '',
          status: typeof r.status === 'string' ? r.status : '' }));
      const next: PayLinkStages = {
        env: res?.env === 'live' ? 'live' : 'sandbox',
        creditBalance: typeof res?.creditBalance === 'number' ? res.creditBalance : null,
        requested: rows(res?.requested),
        waiting: rows(res?.waiting),
        done: rows(res?.done),
      };
      setData(next);
      // 처음 열 때: 직원이 할 일(제작대기)이 있으면 그 탭부터.
      setTab(t => t ?? (next.waiting.length ? 'waiting' : next.requested.length ? 'requested' : 'done'));
    } catch (e) {
      const msg = errMsg(e, '목록을 불러오지 못했습니다.');
      if (msg.includes('다시 로그인')) onAuthError?.();
      else toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [adminTicket, onAuthError]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  async function run(o: PayLinkOrder, fn: () => Promise<unknown>, ok: string) {
    setBusy(o.orderRef);
    try {
      await fn();
      if (ok) toast.success(ok);
    } catch (e) {
      toast.error(errMsg(e, '처리하지 못했습니다.'), { duration: 15000 });
    } finally {
      setBusy(null);
      await load();
    }
  }

  async function copy(o: PayLinkOrder) {
    if (!adminTicket) return;
    setBusy(o.orderRef);
    try {
      const res = await relinkPayLink(adminTicket, o.orderRef);
      await navigator.clipboard.writeText(payLinkUrl(res.token));
      toast.success('링크를 복사했습니다.');
    } catch (e) {
      toast.error(errMsg(e, '복사하지 못했습니다.'));
    } finally {
      setBusy(null);
    }
  }

  function cancel(o: PayLinkOrder) {
    if (!adminTicket) return;
    if (!window.confirm(`${o.names} 결제요청을 취소할까요? 보낸 링크로는 더 이상 결제할 수 없습니다.`)) return;
    void run(o, () => cancelPayLink(adminTicket, o.orderRef), '결제요청을 취소했습니다.');
  }


  if (!adminTicket || !data) return null;

  const counts = { requested: data.requested.length, waiting: data.waiting.length, done: data.done.length };
  const needTotal = data.waiting.reduce((n, o) => n + (o.creditNeeded ?? o.estimatedCost ?? 0), 0);
  const locked = busy !== null || loading;

  return (
    <div className="bg-white rounded-2xl border border-border p-5 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium">결제 링크 주문</p>
        <div className="flex items-center gap-3">
          {data.env !== 'live' && <span className="text-[11px] rounded px-1.5 py-0.5 bg-amber-50 text-amber-700">테스트</span>}
          {data.creditBalance != null && (
            <span className="text-xs text-muted-foreground tabular">충전금 잔액 {formatWon(data.creditBalance)}</span>
          )}
          <button type="button" title="다시 불러오기" onClick={() => void load()} disabled={loading}
            className="text-muted-foreground hover:text-foreground disabled:opacity-40">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <Tabs value={tab ?? 'requested'} onValueChange={v => setTab(v as PayStage)}>
        <TabsList className="grid grid-cols-3 w-full">
          <TabsTrigger value="requested">결제요청 {counts.requested}</TabsTrigger>
          <TabsTrigger value="waiting" className={counts.waiting ? 'text-rose-700 data-[state=active]:text-rose-700' : ''}>
            결제완료(제작대기) {counts.waiting}
            {counts.waiting > 0 && <span className="ml-1 inline-block h-2 w-2 rounded-full bg-rose-500" />}
          </TabsTrigger>
          <TabsTrigger value="done">제작요청완료 {counts.done}</TabsTrigger>
        </TabsList>

        {/* ── 결제요청 ── */}
        <TabsContent value="requested" className="mt-3">
          {counts.requested === 0
            ? <p className="text-xs text-muted-foreground py-4 text-center">결제를 기다리는 링크가 없습니다.</p>
            : (
              <>
              <p className="text-xs text-muted-foreground mb-2">
                고객이 링크로 카드 결제하면 자동으로 결제완료(제작대기)로 넘어갑니다.
                계좌이체·세금계산서 등으로 받았으면 입금 확인 후 [결제완료 처리]를 눌러 주세요.
              </p>
              <div className="rounded-xl border border-border divide-y">
                {data.requested.map(o => (
                  <div key={o.orderRef} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                    <div className="min-w-0">
                      <p className="font-medium truncate">{o.names || '-'}</p>
                      <p className="text-xs text-muted-foreground tabular">
                        {o.orderRef} · {o.books}권 · {formatWon(o.totalAmount)} · {shortDate(o.createdAt)} 보냄
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Button size="sm" variant="outline" onClick={() => setPaying(o)} disabled={locked}
                        title="계좌이체·세금계산서 등 카드가 아닌 결제를 확인했을 때">
                        <CheckCircle2 className="h-4 w-4 mr-1" />결제완료 처리
                      </Button>
                      <button type="button" title="링크 복사" onClick={() => void copy(o)} disabled={locked}
                        className="text-muted-foreground hover:text-foreground disabled:opacity-40">
                        {busy === o.orderRef ? <Loader2 className="h-4 w-4 animate-spin" /> : <Copy className="h-4 w-4" />}
                      </button>
                      <button type="button" title="결제요청 취소" onClick={() => cancel(o)} disabled={locked}
                        className="text-muted-foreground hover:text-red-600 disabled:opacity-40"><Trash2 className="h-4 w-4" /></button>
                    </div>
                  </div>
                ))}
              </div>
              </>
            )}
        </TabsContent>

        {/* ── 결제완료(제작대기) ── */}
        <TabsContent value="waiting" className="mt-3 space-y-2">
          {counts.waiting === 0
            ? <p className="text-xs text-muted-foreground py-4 text-center">제작을 기다리는 주문이 없습니다.</p>
            : (
              <>
                <p className="text-xs text-muted-foreground">
                  고객 결제는 끝났습니다. [제작 요청]을 누르면 배송지·결제 내역·원가·충전금을 확인하는 창이 열리고,
                  거기서 [제작 주문 넣기]를 누르면 스위트북에 주문이 들어갑니다(충전금에서 원가 차감).
                  {needTotal > 0 && ` 원가 합계 ${formatWon(needTotal)}.`}
                </p>
                <div className="rounded-xl border border-border divide-y">
                  {data.waiting.map(o => {
                    const ready = o.status === 'BOOKS_READY';
                    const short = ready && o.creditSufficient === false;
                    return (
                      <div key={o.orderRef} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                        <div className="min-w-0">
                          <p className="font-medium truncate flex items-center gap-2">
                            {o.names || '-'}
                            <span className={`text-[11px] rounded px-1.5 py-0.5 ${ready ? 'bg-sky-50 text-sky-700' : 'bg-rose-50 text-rose-700'}`}>
                              {payStageLabel(o.status)}
                            </span>
                          </p>
                          <p className="text-xs text-muted-foreground">
                            받는 분 {o.recipientName || '-'} · {o.books}권 · {shortDate(o.paidAt)} 결제
                          </p>
                          <p className="text-xs text-muted-foreground">
                            <Money o={o} cost={ready ? o.creditNeeded : o.estimatedCost} />
                          </p>
                          {short && (
                            <p className="text-xs text-rose-600">
                              충전금이 모자랍니다 — 원가 {formatWon(o.creditNeeded ?? 0)} / 잔액 {formatWon(o.creditBalance ?? 0)}. 충전 후 다시 불러오세요.
                            </p>
                          )}
                        </div>
                        <div className="shrink-0">
                          <Button size="sm" variant="outline" onClick={() => setOpened(o.orderRef)} disabled={locked}>
                            <Upload className="h-4 w-4 mr-1" />제작 요청
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
        </TabsContent>

        {/* ── 제작요청완료 ── */}
        <TabsContent value="done" className="mt-3">
          {counts.done === 0
            ? <p className="text-xs text-muted-foreground py-4 text-center">아직 제작 요청한 주문이 없습니다.</p>
            : (
              <div className="rounded-xl border border-border divide-y">
                {data.done.map(o => (
                  <div key={o.orderRef} className="px-4 py-3 text-sm space-y-0.5">
                    <p className="font-medium truncate flex items-center gap-2">
                      {o.names || '-'}
                      <span className="text-[11px] rounded px-1.5 py-0.5 bg-teal-50 text-teal-700">{payStageLabel(o.status)}</span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {o.orderRef} · 받는 분 {o.recipientName || '-'} · {o.books}권 · {shortDate(o.paidAt)} 결제
                      {o.trackingNumber && ` · 운송장 ${o.trackingCarrier ?? ''} ${o.trackingNumber}`}
                    </p>
                    <p className="text-xs text-muted-foreground"><Money o={o} cost={o.vendorCost} /></p>
                  </div>
                ))}
              </div>
            )}
        </TabsContent>
      </Tabs>

      <MarkPaidDialog adminTicket={adminTicket} order={paying} onClose={closePaying}
        onDone={() => { setTab('waiting'); void load(); }} onAuthError={onAuthError} />
      <ProductionDialog adminTicket={adminTicket} orderRef={opened} onClose={closeDialog}
        onChanged={() => void load()} onAuthError={onAuthError} />
    </div>
  );
}
