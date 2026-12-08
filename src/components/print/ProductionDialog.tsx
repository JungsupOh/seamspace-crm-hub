// /print 관리자 — 제작 요청 확인 창
//
// 결제완료(제작대기) 주문을 스위트북에 넘기기 전에 한 화면에서 확인한다.
//   ① 받는 분·연락처·주소·메모, 결제 금액·일시, 권 구성
//   ② 스위트북 충전금 잔액 (스위트북 키가 운영/테스트 중 무엇인지도)
//   ③ [제작 요청] 책 올리기 → 원가·잔액·차익 확인 → (모자라면 충전 후 [다시 확인]) → [주문 넣기]
// 버튼을 누를 때마다 서버에서 다시 읽는다 — 다른 직원이 먼저 처리했으면 409 로 알려 준다.

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, RefreshCw, Send, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  formatWon, getProductionDetail, payStageLabel, prepareProduction, submitProduction,
  type ProductionDetail,
} from '@/lib/print';

interface Props {
  adminTicket: string | null;
  /** 열 주문. null 이면 닫힘 */
  orderRef: string | null;
  onClose: () => void;
  /** 단계가 바뀌었을 때(책 올림·주문 넣음) — 목록을 다시 불러온다 */
  onChanged: () => void;
  onAuthError?: () => void;
}

function fullDate(iso: string | null | undefined) {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-0.5">
      <span className="text-muted-foreground shrink-0">{k}</span>
      <span className="text-right break-all">{v}</span>
    </div>
  );
}

export function ProductionDialog({ adminTicket, orderRef, onClose, onChanged, onAuthError }: Props) {
  const [d, setD] = useState<ProductionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<'prepare' | 'submit' | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!adminTicket || !orderRef) return;
    setLoading(true);
    setError('');
    try {
      setD(await getProductionDetail(adminTicket, orderRef));
    } catch (e) {
      const msg = e instanceof Error ? e.message : '주문을 불러오지 못했습니다.';
      if (msg.includes('다시 로그인')) { onAuthError?.(); onClose(); return; }
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [adminTicket, orderRef, onAuthError, onClose]);

  useEffect(() => {
    setD(null);
    void load();
  }, [load]);

  async function prepare() {
    if (!adminTicket || !d) return;
    setBusy('prepare');
    try {
      await prepareProduction(adminTicket, d.orderRef);
      toast.success('스위트북에 책을 올렸습니다. 원가와 충전금을 확인하고 주문을 넣어 주세요.');
      onChanged();
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '제작 요청에 실패했습니다.', { duration: 15000 });
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function submit() {
    if (!adminTicket || !d) return;
    const cost = d.creditNeeded != null ? `충전금에서 원가 ${formatWon(d.creditNeeded)}이 빠집니다.\n` : '';
    if (!window.confirm(`${d.names} 제작 주문을 넣을까요?\n${cost}받는 분: ${d.recipientName} / ${d.address1}`)) return;
    setBusy('submit');
    try {
      await submitProduction(adminTicket, d.orderRef);
      toast.success(`${d.names} 제작 주문을 넣었습니다.`);
      onChanged();
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '주문을 넣지 못했습니다.', { duration: 15000 });
      await load();
    } finally {
      setBusy(null);
    }
  }

  const ready = d?.status === 'BOOKS_READY';
  const balance = d?.credit?.balance ?? d?.creditBalance ?? null;
  // 우리는 운영인데 스위트북 키가 테스트 키면 주문이 실제로 들어가지 않는다.
  const keyMismatch = d != null && d.credit?.env != null && (d.env === 'live') !== (d.credit.env === 'live');
  const short = ready && d?.creditSufficient === false;
  // 올리기 전: 가격표 기준 예상 원가로 충전이 필요할지 미리 알린다.
  const estimated = !ready ? d?.estimatedCost ?? null : null;
  const likelyShort = estimated != null && balance != null && balance < estimated;
  const locked = busy !== null || loading;

  return (
    <Dialog open={orderRef !== null} onOpenChange={o => { if (!o && !busy) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>제작 요청 확인</DialogTitle>
        </DialogHeader>

        {!d && loading && (
          <div className="py-10 flex justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
        )}
        {!d && error && <p className="text-sm text-destructive py-4">{error}</p>}

        {d && (
          <div className="space-y-4 text-sm">
            <div className="flex items-center gap-2">
              <span className="font-medium">{d.names || '-'}</span>
              <span className={`text-[11px] rounded px-1.5 py-0.5 ${ready ? 'bg-sky-50 text-sky-700' : 'bg-rose-50 text-rose-700'}`}>
                {payStageLabel(d.status)}
              </span>
              {d.env !== 'live' && <span className="text-[11px] rounded px-1.5 py-0.5 bg-amber-50 text-amber-700">테스트</span>}
            </div>

            <section className="rounded-xl border border-border p-3">
              <p className="text-xs font-medium mb-1">받는 분 · 배송지</p>
              <Row k="받는 분" v={d.recipientName || '-'} />
              <Row k="연락처" v={d.recipientPhone || '-'} />
              <Row k="주소" v={<>[{d.postalCode || '-'}] {d.address1} {d.address2}</>} />
              {d.memo && <Row k="메모" v={d.memo} />}
            </section>

            <section className="rounded-xl border border-border p-3">
              <p className="text-xs font-medium mb-1">결제 내역</p>
              <Row k="주문번호" v={<span className="font-mono">{d.orderRef}</span>} />
              <Row k="결제일시" v={fullDate(d.paidAt)} />
              {(d.volumes ?? []).map((v, i) => (
                <Row key={i}
                  k={`${v.name || ''} ${v.volume ?? i + 1}권 · ${v.pages ?? '-'}쪽`}
                  v={v.price != null ? formatWon(v.price) : '-'} />
              ))}
              <Row k="배송비" v={formatWon(d.shippingFee ?? 0)} />
              <div className="border-t mt-1 pt-1 font-medium"><Row k="고객 결제액" v={formatWon(d.totalAmount ?? 0)} /></div>
            </section>

            <section className="rounded-xl border border-border p-3">
              <div className="flex items-center justify-between mb-1">
                <p className="text-xs font-medium">스위트북 충전금</p>
                <button type="button" title="다시 확인" onClick={() => void load()} disabled={locked}
                  className="text-muted-foreground hover:text-foreground disabled:opacity-40">
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <Row k="잔액" v={balance != null ? formatWon(balance) : '확인 못 함'} />
              {d.credit?.error && <p className="text-xs text-rose-600 mb-1">{d.credit.error}</p>}
              {d.credit?.env && <Row k="스위트북 키" v={d.credit.env === 'live' ? '운영' : '테스트'} />}
              {ready && (
                <>
                  <Row k="원가 (충전금 차감)" v={d.creditNeeded != null ? formatWon(d.creditNeeded) : '확인 못 함'} />
                  {d.creditNeeded != null && (
                    <Row k="차익" v={<span className="text-teal-700">{formatWon((d.totalAmount ?? 0) - d.creditNeeded)}</span>} />
                  )}
                </>
              )}
              {!ready && (
                <>
                  <Row k="예상 원가 (가격표 기준)" v={estimated != null ? formatWon(estimated) : '-'} />
                  {estimated != null && (
                    <Row k="예상 차익" v={<span className="text-teal-700">{formatWon((d.totalAmount ?? 0) - estimated)}</span>} />
                  )}
                  <p className="text-xs text-muted-foreground mt-1">정확한 원가는 [제작 요청]으로 책을 올린 뒤 스위트북이 계산합니다.</p>
                  {likelyShort && (
                    <p className="text-xs text-rose-600 mt-1">
                      잔액이 예상 원가보다 적습니다 — 약 {formatWon(estimated - (balance ?? 0))} 충전이 필요합니다.
                    </p>
                  )}
                </>
              )}
              {keyMismatch && (
                <p className="text-xs text-rose-600 mt-1">
                  스위트북 키가 {d.credit?.env === 'live' ? '운영' : '테스트'} 키입니다. 이 화면({d.env === 'live' ? '운영' : '테스트'})과 달라 주문이 실제로 들어가지 않을 수 있습니다.
                </p>
              )}
              {short && (
                <p className="text-xs text-rose-600 mt-1">
                  충전금이 모자랍니다 — 원가 {formatWon(d.creditNeeded ?? 0)} / 잔액 {formatWon(balance ?? 0)}. 스위트북에서 충전한 뒤 ↻ 로 다시 확인해 주세요.
                </p>
              )}
            </section>

            {error && <p className="text-xs text-destructive">{error}</p>}

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={onClose} disabled={busy !== null}>닫기</Button>
              {!ready && (
                <Button onClick={() => void prepare()} disabled={locked}>
                  {busy === 'prepare' ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Upload className="h-4 w-4 mr-1" />}
                  제작 요청 (책 올리기)
                </Button>
              )}
              {ready && (
                <Button onClick={() => void submit()} disabled={locked || short || keyMismatch}>
                  {busy === 'submit' ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Send className="h-4 w-4 mr-1" />}
                  주문 넣기
                </Button>
              )}
            </div>
            {busy === 'prepare' && (
              <p className="text-[11px] text-muted-foreground text-right">PDF 를 스위트북에 올리는 중입니다 (권당 수십 초).</p>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
