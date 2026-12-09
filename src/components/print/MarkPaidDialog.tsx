// /print 관리자 — [결제완료 처리] 창
//
// 카드 결제가 아닌 주문(세금계산서 발행 후 계좌이체 등)을 직원이 입금을 확인하고 넘긴다.
// 결제요청 → 결제완료(제작대기). 그다음은 카드 결제와 같다([제작 요청] → [제작 주문 넣기]).
// 고객이 링크를 열지 않았을 수 있으니 받는 분·배송지를 여기서 넣는다.

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, Loader2, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { formatWon, markPayLinkPaid, type PayLinkOrder, type ShippingInput } from '@/lib/print';
import { openPostcode } from '@/lib/postcode';
import { formatPhone } from '@/lib/utils';

const METHODS = ['계좌이체', '세금계산서', '기타'] as const;
const EMPTY: ShippingInput = { recipientName: '', recipientPhone: '', postalCode: '', address1: '', address2: '', memo: '' };

interface Props {
  adminTicket: string | null;
  /** 처리할 결제요청. null 이면 닫힘 */
  order: PayLinkOrder | null;
  onClose: () => void;
  onDone: () => void;
  onAuthError?: () => void;
}

export function MarkPaidDialog({ adminTicket, order, onClose, onDone, onAuthError }: Props) {
  const [ship, setShip] = useState<ShippingInput>(EMPTY);
  const [method, setMethod] = useState<string>(METHODS[0]);
  const [note, setNote] = useState('');
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const detailRef = useRef<HTMLInputElement>(null);

  // 다른 주문을 열면 비운다
  useEffect(() => {
    setShip(EMPTY); setMethod(METHODS[0]); setNote(''); setNotify(true);
  }, [order?.orderRef]);

  const set = (k: keyof ShippingInput, v: string) => setShip(p => ({ ...p, [k]: v }));
  const ready = !!(ship.recipientName.trim() && ship.recipientPhone.trim() && ship.postalCode.trim() && ship.address1.trim());

  function findAddress() {
    openPostcode(d => {
      setShip(p => ({ ...p, postalCode: d.zonecode, address1: d.address }));
      setTimeout(() => detailRef.current?.focus(), 50);
    });
  }

  async function submit() {
    if (!adminTicket || !order || !ready) return;
    if (!window.confirm(`${order.names} ${formatWon(order.totalAmount)} 입금을 확인했나요?\n결제완료(제작대기)로 넘깁니다.`)) return;
    setBusy(true);
    try {
      await markPayLinkPaid(adminTicket, order.orderRef, ship, { method, note: note.trim(), notify });
      toast.success(`${order.names} 결제완료 처리했습니다. 결제완료(제작대기)에서 [제작 요청]을 눌러 주세요.`);
      onDone();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '처리하지 못했습니다.';
      if (msg.includes('다시 로그인')) { onAuthError?.(); onClose(); return; }
      toast.error(msg, { duration: 15000 });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={order !== null} onOpenChange={o => { if (!o && !busy) onClose(); }}>
      <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>결제완료 처리</DialogTitle>
        </DialogHeader>
        {order && (
          <div className="space-y-4 text-sm">
            <div className="rounded-xl bg-muted/40 px-3 py-2">
              <p className="font-medium">{order.names || '-'}</p>
              <p className="text-xs text-muted-foreground tabular">
                {order.orderRef} · {order.books}권 · <span className="font-medium text-foreground">{formatWon(order.totalAmount)}</span>
              </p>
            </div>
            <p className="text-xs text-muted-foreground">
              카드가 아닌 방법(세금계산서·계좌이체 등)으로 받은 주문입니다. 입금을 확인한 뒤 받는 분·배송지를 넣어 주세요.
              결제 링크로 카드 결제가 되면 이 단계 없이 자동으로 넘어갑니다.
            </p>

            <section className="space-y-2">
              <p className="text-xs font-medium">결제 수단</p>
              <div className="flex gap-2">
                {METHODS.map(m => (
                  <button key={m} type="button" onClick={() => setMethod(m)}
                    className={`text-xs rounded-lg border px-3 py-1.5 ${method === m ? 'border-primary bg-primary/5 text-primary' : 'border-border'}`}>
                    {m}
                  </button>
                ))}
              </div>
              <Input placeholder="메모 (입금자명·입금일·세금계산서 번호 등)" value={note} maxLength={100}
                onChange={e => setNote(e.target.value)} />
            </section>

            <section className="space-y-2">
              <p className="text-xs font-medium">받는 분 · 배송지</p>
              <div className="grid grid-cols-2 gap-2">
                <Input placeholder="받는 분 *" value={ship.recipientName} onChange={e => set('recipientName', e.target.value)} />
                <Input placeholder="연락처 *" inputMode="numeric" value={ship.recipientPhone}
                  onChange={e => set('recipientPhone', formatPhone(e.target.value))} />
              </div>
              <div className="flex gap-2">
                <Input placeholder="우편번호 *" value={ship.postalCode} readOnly onClick={findAddress} className="cursor-pointer" />
                <Button type="button" variant="outline" onClick={findAddress}><Search className="h-4 w-4 mr-1" />주소 찾기</Button>
              </div>
              <Input placeholder="주소 * (주소 찾기로 입력)" value={ship.address1} readOnly onClick={findAddress} className="cursor-pointer" />
              <Input ref={detailRef} placeholder="상세주소 (동·호수)" value={ship.address2 ?? ''} onChange={e => set('address2', e.target.value)} />
              <Input placeholder="배송 메모" value={ship.memo ?? ''} onChange={e => set('memo', e.target.value)} />
            </section>

            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={notify} onChange={e => setNotify(e.target.checked)} />
              받는 분에게 결제완료 알림톡 보내기
            </label>

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={onClose} disabled={busy}>닫기</Button>
              <Button onClick={() => void submit()} disabled={busy || !ready}>
                {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <CheckCircle2 className="h-4 w-4 mr-1" />}
                결제완료 처리
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
