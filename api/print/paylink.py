"""
POST /api/print/paylink — 결제 링크

관리자가 만든 책을 고객에게 링크로 보내, 고객이 배송지 입력 → 결제 → 주문까지 한다.
관리자가 결제하지 않는다. (Vercel 함수 수 상한 때문에 세 동작을 한 엔드포인트에 둔다.)

  action=create  {adminTicket, people[]}            -> {token, orderRef, totalAmount, expiresAt, env}
                 관리자만. 가격은 서버가 페이지 수로 다시 매겨 링크에 서명한다.
  action=view    {t}                                -> 고객 화면 내용 (+ paid / booksOk)
  action=place   {t, shipping, paymentKey?, orderId?, amount?}  -> {ok, orderRef, ...}

**결제 전에는 스위트북에 아무것도 보내지 않는다.** 관리자가 만든 PDF 는 우리 버킷에만
보관되고(generate hold=True), 링크에는 그 PDF 경로가 서명돼 묶인다. PDF 를 만든 날과
고객이 결제하는 날이 며칠 벌어져도 인쇄되는 건 관리자가 만든 바로 그 파일이다.

결제가 들어오면 순서는
  ① 보관 PDF 로 스위트북 책 생성·업로드·최종화 (publish_held — 다시 불러도 책이 두 번 안 생긴다)
  ② 토스 결제 승인 — 토스는 승인 호출 전까지 돈을 가져가지 않으므로 ①이 실패하면 결제 없이 멈춘다
  ③ 스위트북 주문 → print_orders 기록

**결제가 먼저다. 충전금은 나중에 채워도 된다.** 스위트북은 주문하는 순간 우리 충전금에서
원가를 빼고, 모자라면 402 로 거절한다. 그래도 고객 결제는 그대로 두고 주문을
'결제 완료 · 제작 대기'(print_orders.status = AWAITING_CREDIT, 그 밖의 실패는 ORDER_FAILED)로
보관한다. 관리자가 충전한 뒤 /print 의 '제작 대기' 목록에서 제작 넣기(action=submit)를 누르면
그때 주문이 들어간다. 고객에게는 결제 완료로 보이고, 제작 시작은 알림톡으로 안내된다.

주문번호(orderRef)를 토스 orderId·스위트북 주문 Idempotency-Key·print_orders.order_ref 에
똑같이 써서 한 링크로 두 번 결제·주문되지 않는다.

**운영(live)에서는 결제 없이 주문할 수 없다.** 링크만 있으면 누구나 이 엔드포인트를 부를 수
있으므로, live 에서 paymentKey 가 없으면 거부한다. Sandbox 는 반대로 결제를 받지 않는다
(책이 안 만들어지는데 돈만 빠지는 조합 — order.py 머리말).

관리자 동작(adminTicket 필요):
  action=held    결제 완료 · 제작 대기 목록 + 충전금 잔액
  action=submit  {orderRef}  대기 주문을 스위트북에 넣는다
"""

import os
import sys
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _lib import bookbuild, mdiary, ordering, paylink, session, sweetbook
from _lib.http import read_json, send_json


def _env():
    return "live" if sweetbook.is_live() else "sandbox"


def _load(token):
    link = session.read_paylink(token)
    if link["env"] != _env():
        # Sandbox 에서 만든 책은 운영 주문에 쓸 수 없다(반대도 마찬가지).
        raise paylink.LinkError("이 링크는 더 이상 쓸 수 없습니다. 담당자에게 새 링크를 요청해 주세요.", 410)
    return link


def _already(ref):
    """이미 주문된 링크인지. 조회 실패는 None(모름)으로 돌려 호출부가 판단하게 한다."""
    try:
        return ordering.find_order(ref) or False
    except Exception as e:  # noqa: BLE001
        print(f"[paylink] print_orders 조회 실패 ref={ref}: {e}", file=sys.stderr)
        return None


class handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            body = read_json(self)
            action = (body.get("action") or "").strip()
            if action == "create":
                return self._create(body)
            if action == "view":
                return self._view(body)
            if action == "place":
                return self._place(body)
            if action in ("held", "submit"):
                admin = self._admin(body)
                if admin is None:
                    return None
                return self._held() if action == "held" else self._submit(body, admin)
            return send_json(self, {"error": f"알 수 없는 action: {action}"}, 400)
        except session.SessionError as e:
            return send_json(self, {"error": str(e)}, e.status)
        except paylink.LinkError as e:
            return send_json(self, {"error": str(e)}, e.status)
        except Exception as e:  # noqa: BLE001
            print(f"[paylink] 오류: {e}", file=sys.stderr)
            return send_json(self, {"error": "처리 중 오류가 발생했습니다."}, 500)

    def _admin(self, body):
        """관리자 표를 확인한다. 아니면 응답을 보내고 None."""
        try:
            admin = session.read_admin(body.get("adminTicket"))
        except session.SessionError:
            send_json(self, {"error": "결제 링크 기능을 쓰려면 다시 로그인해 주세요."}, 401)
            return None
        if not mdiary.is_admin(admin):
            send_json(self, {"error": "관리자만 쓸 수 있습니다."}, 403)
            return None
        return admin

    # ── 관리자: 링크 만들기 ──────────────────────────────
    def _create(self, body):
        admin = self._admin(body)
        if admin is None:
            return None

        people, product, shipping, amount, books = paylink.build(body.get("people"))
        ref = ordering.new_order_ref()
        token = session.make_paylink(ref, _env(), people, product, shipping, amount)
        link = session.read_paylink(token)
        print(f"[paylink] 생성 ref={ref} by={admin} people={len(people)} books={books} amount={amount}",
              file=sys.stderr)
        return send_json(self, {
            "token": token, "orderRef": ref, "env": _env(),
            "totalAmount": amount, "expiresAt": link["exp"],
            "people": [p["n"] for p in people], "books": books,
        })

    # ── 고객: 링크 열기 ──────────────────────────────────
    def _view(self, body):
        link = _load(body.get("t"))
        out = paylink.public_view(link)
        out["env"] = _env()
        out["paymentEnabled"] = sweetbook.is_live()
        done = _already(link["ref"])
        out["paid"] = bool(done)
        if done:
            out["orderStatus"] = done.get("status")
        return send_json(self, out)

    # ── 고객: 결제 승인 → 주문 ───────────────────────────
    def _place(self, body):
        link = _load(body.get("t"))
        ref = link["ref"]
        live = sweetbook.is_live()

        shipping = body.get("shipping") or {}
        missing = ordering.require_shipping(shipping)
        if missing:
            return send_json(self, {"error": f"{', '.join(missing)}을(를) 입력해 주세요."}, 400)

        payment_key = body.get("paymentKey")
        if payment_key and not live:
            return send_json(self, {"error": "테스트(Sandbox) 환경에서는 결제를 받지 않습니다."}, 400)
        if live and not payment_key:
            return send_json(self, {"error": "결제가 필요합니다."}, 402)
        if payment_key:
            if (body.get("orderId") or "") != ref:
                return send_json(self, {"error": "결제 정보가 이 링크와 맞지 않습니다."}, 400)
            sent = body.get("amount")
            if sent is None or int(sent) != link["amount"]:
                return send_json(self, {"error": "결제 금액이 링크 금액과 다릅니다."}, 409)

        done = _already(ref)
        if done:
            return send_json(self, {"error": "이미 결제·주문이 완료된 링크입니다.", "alreadyPaid": True,
                                    "orderRef": ref}, 409)

        # ① 보관 PDF 로 스위트북 책을 만든다 — 결제 승인 전에. 실패하면 돈을 받지 않고 멈춘다.
        #    권마다 내려받기·업로드라 순서대로 하면 여러 권일 때 60초 상한에 걸린다. 나란히 올린다.
        try:
            held = paylink.held_volumes(link)
            with ThreadPoolExecutor(max_workers=min(4, len(held))) as pool:
                uids = list(pool.map(bookbuild.publish_held, held))   # 순서 유지
        except Exception as e:  # noqa: BLE001
            print(f"[paylink] 책 업로드 실패 ref={ref}: {e}", file=sys.stderr)
            return send_json(self, {
                "error": "인쇄 파일을 준비하지 못해 결제를 진행하지 않았습니다. "
                         "결제되지 않았으니 안심하시고, 잠시 뒤 다시 시도하거나 담당자에게 문의해 주세요.",
            }, 502)

        payment = None
        if payment_key:
            try:
                payment = ordering.toss_confirm(payment_key, ref, link["amount"])   # ②
            except Exception as e:  # noqa: BLE001
                print(f"[paylink] 결제 승인 실패 ref={ref}: {e}", file=sys.stderr)
                return send_json(self, {"error": f"결제 승인에 실패했습니다. {e}"}, 402)

        ctx = paylink.order_context(link, uids)
        try:
            order = sweetbook.create_order(uids, shipping, external_ref=ref, idempotency_key=ref)   # ③
        except sweetbook.SweetbookError as e:
            # 결제는 그대로 두고 '제작 대기'로 보관한다. 관리자가 충전한 뒤 제작 넣기.
            held = "AWAITING_CREDIT" if e.status == 402 else "ORDER_FAILED"
            print(f"[paylink] 스위트북 주문 보류 ref={ref} paid={bool(payment)} status={held}: {e}",
                  file=sys.stderr)
            try:
                ordering.save_order(ref, None, shipping, ctx, live, status=held)
            except Exception as se:  # noqa: BLE001
                # 기록마저 못 남기면 사람이 직접 봐야 한다 — 다시 결제하지 않게 알린다.
                print(f"[paylink] 보류 기록 실패 ref={ref}: {se}", file=sys.stderr)
                return send_json(self, {
                    "error": "결제는 완료되었지만 제작 접수가 지연되고 있습니다. 담당자가 확인 후 연락드립니다.",
                    "orderRef": ref, "needsManualAction": True,
                }, 502)
            view = paylink.public_view(link)
            return send_json(self, {
                "ok": True, "orderRef": ref, "saved": True, "paid": payment is not None,
                "queued": True,
                "people": view["people"], "totalAmount": link["amount"],
                "receiptUrl": (payment or {}).get("receiptUrl"),
            })

        saved = True
        try:
            ordering.save_order(ref, order, shipping, ctx, live)
        except Exception as e:  # noqa: BLE001
            saved = False
            print(f"[paylink] print_orders 저장 실패 ref={ref}: {e}", file=sys.stderr)

        view = paylink.public_view(link)
        return send_json(self, {
            "ok": True, "orderRef": ref, "saved": saved, "paid": payment is not None,
            "queued": False,
            "people": view["people"], "totalAmount": link["amount"],
            "receiptUrl": (payment or {}).get("receiptUrl"),
        })

    # ── 관리자: 결제 완료 · 제작 대기 ────────────────────
    def _held(self):
        rows = [r for r in ordering.held_orders() if (r.get("vendor_env") or "sandbox") == _env()]
        # 잔액은 견적 응답의 creditBalance 를 쓴다(필드 이름이 확인된 값).
        balance = None
        out = []
        for r in rows:
            need = None
            try:
                est = sweetbook.estimate(r.get("book_uids") or []) or {}
                need = est.get("paidCreditAmount")
                balance = est.get("creditBalance", balance)
            except sweetbook.SweetbookError as e:
                print(f"[paylink] 대기 주문 견적 실패 ref={r.get('order_ref')}: {e}", file=sys.stderr)
            out.append({
                "orderRef": r.get("order_ref"), "status": r.get("status"),
                "names": r.get("diary_name") or "", "recipientName": r.get("recipient_name") or "",
                "books": len(r.get("book_uids") or []), "totalAmount": r.get("total_amount") or 0,
                "creditNeeded": need, "paidAt": r.get("ordered_at") or r.get("created_at"),
            })
        return send_json(self, {"env": _env(), "creditBalance": balance, "orders": out})

    def _submit(self, body, admin):
        ref = (body.get("orderRef") or "").strip()
        row = next((r for r in ordering.held_orders() if r.get("order_ref") == ref), None)
        if not row:
            return send_json(self, {"error": "제작 대기 중인 주문이 아닙니다. 이미 들어갔을 수 있습니다."}, 404)
        if (row.get("vendor_env") or "sandbox") != _env():
            return send_json(self, {"error": "다른 환경(테스트/운영)에서 결제된 주문입니다."}, 409)
        shipping = {
            "recipientName": row.get("recipient_name") or "", "recipientPhone": row.get("recipient_phone") or "",
            "postalCode": row.get("postal_code") or "", "address1": row.get("address1") or "",
            "address2": row.get("address2") or "", "memo": row.get("shipping_memo") or "",
        }
        try:
            # 같은 주문번호를 멱등 키로 — 두 번 눌러도 주문은 하나다.
            order = sweetbook.create_order(row.get("book_uids") or [], shipping,
                                           external_ref=ref, idempotency_key=ref)
        except sweetbook.SweetbookError as e:
            msg = "충전금이 아직 모자랍니다. 충전 후 다시 눌러 주세요." if e.status == 402 else f"주문 실패 — {e}"
            return send_json(self, {"error": msg}, e.status if e.status >= 400 else 502)
        try:
            ordering.mark_ordered(ref, order)
        except Exception as e:  # noqa: BLE001
            # 주문은 들어갔다. 기록만 못 고쳤으니 성공으로 알리되 표시한다(다시 누르면 멱등이라 안전).
            print(f"[paylink] 대기 주문 기록 갱신 실패 ref={ref}: {e}", file=sys.stderr)
            return send_json(self, {"ok": True, "orderRef": ref, "saved": False, "order": order})
        print(f"[paylink] 대기 주문 제작 넣음 ref={ref} by={admin}", file=sys.stderr)
        return send_json(self, {"ok": True, "orderRef": ref, "saved": True, "order": order})
