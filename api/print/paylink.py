"""
POST /api/print/paylink — 결제 링크와 그 뒤의 제작 단계

관리자가 만든 책을 고객에게 링크로 보내 고객이 배송지 입력·결제를 하고, 그 뒤 **직원이**
스위트북에 제작 요청 → 충전금 확인 → 주문을 넣는다. (Vercel 함수 수 상한 때문에 한 엔드포인트에 둔다.)

결제는 두 단계다.
  ① 고객 → 우리   마진 포함 판매가(pricing.price_for, VAT 포함). 토스로 받는다.
  ② 우리 → 스위트북  원가. 스위트북이 주문 때 충전금에서 뺀다 — 우리는 금액을 보내지 않는다.
고객은 ①만 본다. 충전금·스위트북 상태는 관리자 화면에만 있다.

단계(print_orders.status — ordering.py 머리말)
  결제요청        PAYMENT_REQUESTED    링크를 만들 때 행을 만든다
  결제완료(제작대기) AWAITING_PRODUCTION  고객 결제 끝. 스위트북엔 아직 아무것도 없다
                  BOOKS_READY          직원 [제작 요청] — 보관 PDF 로 스위트북 책을 올렸다
  제작요청완료     (스위트북 상태)        직원 [주문 넣기] — 충전금에서 원가가 빠지고 제작 시작

고객 동작
  action=view   {t}                    고객 화면 내용 (+ paid). t 는 짧은 링크(주문번호.서명) 또는 옛 긴 링크
  action=lookup {name, phone}          /shop 주문조회 — 받는 분 이름+연락처, 최근 30일
  action=place  {t, shipping, paymentKey?, orderId?, amount?}
                행이 결제요청 상태인지 → 보관 PDF 가 있는지 → 토스 승인 → 결제완료로 갱신
                → 결제완료 알림톡(UH_5411) + 직원 텔레그램 (둘 다 실패해도 결제는 성공).
                **스위트북은 부르지 않는다.** 파일이 없거나 취소된 링크면 승인하지 않는다(돈 안 받음).

관리자 동작 (adminTicket — 로그인 때 받은 서명 표)
  action=create   {people[]}        링크 만들기. 금액은 서버가 페이지 수로 다시 매겨 서명 + 결제요청 행
  action=stages   {}                세 단계 목록 + 충전금 잔액
  action=detail   {orderRef}        제작 요청 확인 창 — 배송지·결제 내역·권 구성 + 충전금(+ 책을 올렸으면 견적)
  action=relink   {orderRef}        결제요청 링크 다시 받기(짧은 링크 — 주문번호가 같으니 늘 같은 링크)
  action=cancel   {orderRef}        결제요청 취소(결제 전만)
  action=prepare  {orderRef}        [제작 요청] 보관 PDF → 스위트북 책 생성·업로드·최종화(멱등) → 견적
  action=submit   {orderRef}        [주문 넣기] 견적 재확인, 충전금이 모자라면 주문하지 않고 알린다
  action=produce  {orderRef}        [제작 주문 넣기] prepare + submit 한 번에 (확인 창이 쓰는 버튼)

**한 번만 결제·주문된다.** 주문번호(orderRef)를 토스 orderId·스위트북 주문 Idempotency-Key·
print_orders.order_ref 에 똑같이 쓰고, 상태 갱신은 '그 상태일 때만' 고친다(ordering._patch).

**운영(live)에서는 결제 없이 결제완료가 될 수 없다.** 링크만 있으면 누구나 부를 수 있으므로
live 에서 paymentKey 가 없으면 거부한다. Sandbox 는 반대로 결제를 받지 않는다.
"""

import os
import sys
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _lib import bookbuild, mdiary, ordering, paylink, pricing, session, storage, sweetbook
from _lib.http import read_json, send_json


def _env():
    return "live" if sweetbook.is_live() else "sandbox"


def _load(token):
    """링크 → 링크 내용. 짧은 링크(주문번호.서명)는 print_orders 행에서, 옛 긴 링크는 서명된 본문에서."""
    if session.is_short_paylink(token):
        ref = session.read_short_paylink(token)
        row = ordering.find_order(ref)
        if not row:
            raise paylink.LinkError("결제 링크를 찾지 못했습니다. 담당자에게 문의해 주세요.", 404)
        link = paylink.link_dict_from_row(row)
    else:
        link = session.read_paylink(token)
    if link["env"] != _env():
        # Sandbox 에서 만든 링크는 운영에서 쓸 수 없다(반대도 마찬가지).
        raise paylink.LinkError("이 링크는 더 이상 쓸 수 없습니다. 담당자에게 새 링크를 요청해 주세요.", 410)
    return link


def _estimate(uids):
    """견적 — 원가(충전금 차감액)·잔액·충분 여부. 실패하면 None."""
    try:
        est = sweetbook.estimate(uids) or {}
    except sweetbook.SweetbookError as e:
        print(f"[paylink] 견적 실패: {e}", file=sys.stderr)
        return None
    return {
        "creditNeeded": ordering._as_int(est.get("paidCreditAmount")),
        "creditBalance": ordering._as_int(est.get("creditBalance")),
        "creditSufficient": est.get("creditSufficient") is not False,
    }


def _credit():
    """스위트북 충전금 — {balance, env('live'|'test'), error}. 실패하면 balance None + 이유."""
    try:
        c = sweetbook.credits() or {}
    except sweetbook.SweetbookError as e:
        print(f"[paylink] 충전금 조회 실패: {e}", file=sys.stderr)
        if "환경 불일치" in str(e):
            want = "운영(live)" if sweetbook.is_live() else "테스트(sandbox)"
            msg = f"스위트북 API 키가 {want} 키가 아닙니다. Vercel 의 SWEETBOOK_API_KEY 를 {want} 키로 바꿔야 합니다."
        else:
            msg = f"스위트북에 연결하지 못했습니다 — {e}"
        return {"balance": None, "env": None, "error": msg}
    return {"balance": ordering._as_int(c.get("balance")), "env": c.get("env") or None, "error": None}


def _spec():
    """스위트북 판형 단가(계정 실제 단가). 실패하면 None — estimate_cost 가 표 값으로 계산한다."""
    try:
        return sweetbook.book_spec(pricing.VENDORS["sweetbook"]["spec"])
    except Exception as e:  # noqa: BLE001
        print(f"[paylink] 판형 단가 조회 실패: {e}", file=sys.stderr)
        return None


def _estimated_cost(row, spec=None):
    """책을 올리기 전 원가(충전금 차감액) — 스위트북 판형 단가로 계산. 올린 뒤에는 견적 API 값을 쓴다."""
    return pricing.estimate_cost([v.get("pages") for v in (row.get("volumes") or [])], spec=spec)


def _row_summary(r):
    """관리자 목록 한 줄. 판매가·원가·차익을 함께."""
    vols = r.get("volumes") or []
    sale = int(r.get("total_amount") or 0)
    cost = r.get("vendor_cost")
    return {
        "orderRef": r.get("order_ref"),
        "status": r.get("status"),
        "names": r.get("diary_name") or "",
        "books": len(vols),
        "pages": [v.get("pages") for v in vols],
        "totalAmount": sale,
        "vendorCost": cost,
        "margin": (sale - cost) if isinstance(cost, int) else None,
        "recipientName": r.get("recipient_name") or "",
        "recipientPhone": r.get("recipient_phone") or "",
        "createdAt": r.get("created_at"),
        "paidAt": r.get("ordered_at"),
        "trackingCarrier": r.get("tracking_carrier"),
        "trackingNumber": r.get("tracking_number"),
    }


class handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            body = read_json(self)
            action = (body.get("action") or "").strip()
            if action == "view":
                return self._view(body)
            if action == "place":
                return self._place(body)
            if action == "lookup":
                return self._lookup(body)
            admin_actions = {
                "create": self._create, "stages": self._stages, "relink": self._relink,
                "cancel": self._cancel, "prepare": self._prepare, "submit": self._submit,
                "detail": self._detail, "produce": self._produce, "markpaid": self._markpaid,
            }
            if action in admin_actions:
                admin = self._admin(body)
                if admin is None:
                    return None
                return admin_actions[action](body, admin)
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

    def _row(self, body, statuses):
        """주문번호로 행을 읽고 허용 상태인지 본다. 아니면 LinkError."""
        ref = (body.get("orderRef") or "").strip()
        row = ordering.find_order(ref) if ref else None
        if not row:
            raise paylink.LinkError("주문을 찾지 못했습니다.", 404)
        if (row.get("vendor_env") or "sandbox") != _env():
            raise paylink.LinkError("다른 환경(테스트/운영)의 주문입니다.", 409)
        if row.get("status") not in statuses or row.get("vendor_order_uid"):
            raise paylink.LinkError("이미 다음 단계로 넘어간 주문입니다. 목록을 새로 불러 주세요.", 409)
        return row

    # ── 관리자: 결제요청 ─────────────────────────────────
    def _create(self, body, admin):
        people, product, shipping, amount, books = paylink.build(body.get("people"))
        ref = ordering.new_order_ref()
        token = session.make_paylink(ref, _env(), people, product, shipping, amount)
        link = session.read_paylink(token)
        # 결제요청 행 — 세 단계 목록이 서버에서 보이게(다른 직원·다른 PC 에서도).
        ordering.create_request(ref, paylink.order_context(link), sweetbook.is_live())
        print(f"[paylink] 결제요청 ref={ref} by={admin} people={len(people)} books={books} amount={amount}",
              file=sys.stderr)
        # 고객에게 보내는 건 짧은 링크 — 내용은 방금 만든 행에서 읽는다.
        return send_json(self, {
            "token": session.make_short_paylink(ref), "orderRef": ref, "env": _env(),
            "totalAmount": amount, "expiresAt": 0,
            "people": [p["n"] for p in people], "books": books,
        })

    def _relink(self, body, admin):
        row = self._row(body, (ordering.REQUESTED,))
        paylink.link_dict_from_row(row)   # 행에 책 정보가 온전한지 — 고객이 열 수 없는 링크를 주지 않게
        return send_json(self, {"token": session.make_short_paylink(row["order_ref"]),
                                "orderRef": row["order_ref"], "expiresAt": 0})

    def _cancel(self, body, admin):
        row = self._row(body, (ordering.REQUESTED,))
        if not ordering.mark_cancelled(row["order_ref"]):
            raise paylink.LinkError("방금 결제되었거나 이미 취소된 주문입니다.", 409)
        print(f"[paylink] 결제요청 취소 ref={row['order_ref']} by={admin}", file=sys.stderr)
        return send_json(self, {"ok": True})

    def _markpaid(self, body, admin):
        """
        [결제완료 처리] — 카드가 아닌 결제(세금계산서·계좌이체 등)를 직원이 확인하고 넘긴다.
        결제요청 → 결제완료(제작대기). 고객이 링크를 열지 않았을 수 있으니 배송지는 직원이 넣는다.
        토스를 거치지 않을 뿐 그 뒤(알림톡·텔레그램·제작 요청)는 카드 결제와 같다.
        """
        row = self._row(body, (ordering.REQUESTED,))
        ref = row["order_ref"]
        shipping = body.get("shipping") or {}
        missing = ordering.require_shipping(shipping)
        if missing:
            raise paylink.LinkError(f"{', '.join(missing)}을(를) 입력해 주세요.")
        method = str(body.get("method") or "계좌이체").strip()[:20]
        note = str(body.get("note") or "").strip()[:100]
        link = paylink.link_dict_from_row(row)
        # 카드 결제와 같은 확인 — 인쇄 파일이 없으면 넘기지 않는다(제작 요청에서 막힌다).
        paths = [p for h in paylink.held_volumes(link) for p in (h["path"], h["coverPath"])]
        if [p for p in paths if not storage.exists(p)]:
            raise paylink.LinkError("보관된 인쇄 파일을 찾지 못했습니다. PDF 를 다시 만들어 새 결제요청을 만들어 주세요.", 409)
        if not ordering.mark_paid(ref, shipping):
            raise paylink.LinkError("방금 결제되었거나 취소된 주문입니다. 목록을 새로 불러 주세요.", 409)
        print(f"[paylink] 결제완료 처리 ref={ref} by={admin} method={method} note={note!r}", file=sys.stderr)
        view = paylink.public_view(link)
        product_name = ordering.book_product_name(
            [p["name"] for p in view["people"]], sum(len(p.get("volumes") or []) for p in view["people"]))
        alimtalk = False
        if sweetbook.is_live():
            if body.get("notify", True) is not False:
                alimtalk = ordering.send_paid_alimtalk(
                    shipping.get("recipientName"), shipping.get("recipientPhone"), product_name)
            via = f"{method} · {admin} 처리" + (f" · {note}" if note else "")
            ordering.notify_paid_telegram(ref, shipping, product_name, link["amount"], via=via)
        return send_json(self, {"ok": True, "orderRef": ref, "alimtalk": alimtalk})

    # ── 관리자: 세 단계 목록 ─────────────────────────────
    def _stages(self, body, admin):
        lists = ordering.list_paylink_orders(_env())
        waiting = []
        spec = _spec() if lists["waiting"] else None
        credit = _credit() if lists["waiting"] else None
        balance = (credit or {}).get("balance")
        for r in lists["waiting"]:
            item = _row_summary(r)
            if r.get("status") != ordering.BOOKS_READY:
                cost = _estimated_cost(r, spec)
                item["estimatedCost"] = cost
                if cost is not None:
                    item["margin"] = item["totalAmount"] - cost
            if r.get("status") == ordering.BOOKS_READY:
                est = _estimate(r.get("book_uids") or [])
                if est:
                    item.update(est)
                    balance = est["creditBalance"] if est["creditBalance"] is not None else balance
                    if est["creditNeeded"] is not None:
                        item["margin"] = item["totalAmount"] - est["creditNeeded"]
            waiting.append(item)
        return send_json(self, {
            "env": _env(),
            "creditBalance": balance,
            "requested": [_row_summary(r) for r in lists["requested"]],
            "waiting": waiting,
            "done": [_row_summary(r) for r in lists["done"]],
        })

    # ── 관리자: 제작 요청 확인 창 ─────────────────────────
    def _detail(self, body, admin):
        row = self._row(body, ordering.WAITING_STATUSES)
        out = _row_summary(row)
        out.update({
            "postalCode": row.get("postal_code") or "", "address1": row.get("address1") or "",
            "address2": row.get("address2") or "", "memo": row.get("shipping_memo") or "",
            "productAmount": int(row.get("product_amount") or 0), "shippingFee": int(row.get("shipping_fee") or 0),
            "volumes": [
                {"name": v.get("name") or "", "volume": v.get("volume"), "from": v.get("from"), "to": v.get("to"),
                 "pages": v.get("pages"), "price": v.get("price")}
                for v in (row.get("volumes") or [])
            ],
            "env": _env(),
            "credit": _credit(),
        })
        if row.get("status") == ordering.BOOKS_READY:
            est = _estimate(row.get("book_uids") or [])
            if est:
                out.update(est)
                if est["creditNeeded"] is not None:
                    out["margin"] = out["totalAmount"] - est["creditNeeded"]
        else:
            cost = _estimated_cost(row, _spec())
            out["estimatedCost"] = cost
            if cost is not None:
                out["margin"] = out["totalAmount"] - cost
        return send_json(self, out)

    # ── 관리자: [제작 요청] — 보관 PDF 를 스위트북에 올린다 ──
    def _upload(self, row, admin):
        """보관 PDF → 스위트북 책(멱등) → BOOKS_READY. 책 번호 목록. 실패하면 RuntimeError."""
        held = paylink.held_from_row(row)
        # 권마다 내려받기·업로드라 순서대로 하면 여러 권일 때 오래 걸린다. 나란히 올린다.
        try:
            with ThreadPoolExecutor(max_workers=min(4, len(held))) as pool:
                uids = list(pool.map(bookbuild.publish_held, held))   # 순서 유지
        except Exception as e:  # noqa: BLE001
            print(f"[paylink] 제작 요청 실패 ref={row['order_ref']}: {e}", file=sys.stderr)
            raise RuntimeError(f"스위트북에 책을 올리지 못했습니다 — {e}")
        ordering.mark_books_ready(row["order_ref"], uids)
        print(f"[paylink] 제작 요청 ref={row['order_ref']} by={admin} books={len(uids)}", file=sys.stderr)
        return uids

    def _order(self, row, uids, admin):
        """견적 재확인 → 충전금이 충분하면 주문(멱등 키=주문번호). (응답 본문, 상태 코드)."""
        ref = row["order_ref"]
        est = _estimate(uids)
        if est is None:
            return {"error": "스위트북 견적을 확인하지 못했습니다. 잠시 뒤 다시 눌러 주세요."}, 502
        if not est["creditSufficient"]:
            return {
                "error": f"충전금이 모자랍니다 — 원가 {est['creditNeeded'] or 0:,}원 / 잔액 {est['creditBalance'] or 0:,}원. "
                         "충전 후 다시 눌러 주세요. (책은 올려 두었습니다)",
                **est,
            }, 402
        shipping = {
            "recipientName": row.get("recipient_name") or "", "recipientPhone": row.get("recipient_phone") or "",
            "postalCode": row.get("postal_code") or "", "address1": row.get("address1") or "",
            "address2": row.get("address2") or "", "memo": row.get("shipping_memo") or "",
        }
        try:
            # 같은 주문번호를 멱등 키로 — 두 번 눌러도 주문은 하나다.
            order = sweetbook.create_order(uids, shipping, external_ref=ref, idempotency_key=ref)
        except sweetbook.SweetbookError as e:
            msg = "충전금이 모자랍니다. 충전 후 다시 눌러 주세요." if e.status == 402 else f"주문 실패 — {e}"
            return {"error": msg}, (e.status if e.status >= 400 else 502)
        try:
            ordering.mark_ordered(ref, order)
        except Exception as e:  # noqa: BLE001
            # 주문은 들어갔다. 기록만 못 고쳤으니 성공으로 알리되 표시한다(다시 눌러도 멱등이라 안전).
            print(f"[paylink] 주문 기록 갱신 실패 ref={ref}: {e}", file=sys.stderr)
            return {"ok": True, "orderRef": ref, "saved": False}, 200
        print(f"[paylink] 주문 넣음 ref={ref} by={admin} cost={(order or {}).get('totalAmount')}", file=sys.stderr)
        return {"ok": True, "orderRef": ref, "saved": True, "cost": ordering._as_int((order or {}).get("totalAmount"))}, 200

    def _prepare(self, body, admin):
        row = self._row(body, ordering.WAITING_STATUSES)
        try:
            uids = self._upload(row, admin)
        except RuntimeError as e:
            return send_json(self, {"error": str(e)}, 502)
        return send_json(self, {"ok": True, "orderRef": row["order_ref"], **(_estimate(uids) or {})})

    # ── 관리자: [주문 넣기] — 충전금에서 원가가 빠진다 ────
    def _submit(self, body, admin):
        row = self._row(body, (ordering.BOOKS_READY,))
        payload, status = self._order(row, row.get("book_uids") or [], admin)
        return send_json(self, payload, status)

    # ── 관리자: [제작 주문 넣기] — 책 올리기 + 주문을 한 번에 ──
    def _produce(self, body, admin):
        """
        직원이 확인 창에서 원가·충전금을 보고 누른다. 아직 안 올렸으면 올리고, 바로 주문한다.
        충전금이 모자라면 책만 올려 둔 채(BOOKS_READY) 402 — 충전 후 다시 누르면 주문만 한다.
        """
        row = self._row(body, ordering.WAITING_STATUSES)
        uids = row.get("book_uids") or []
        if row.get("status") != ordering.BOOKS_READY or not uids:
            try:
                uids = self._upload(row, admin)
            except RuntimeError as e:
                return send_json(self, {"error": str(e)}, 502)
        payload, status = self._order(row, uids, admin)
        return send_json(self, payload, status)

    # ── 고객: 링크 열기 ──────────────────────────────────
    def _view(self, body):
        link = _load(body.get("t"))
        out = paylink.public_view(link)
        out["env"] = _env()
        out["paymentEnabled"] = sweetbook.is_live()
        try:
            row = ordering.find_order(link["ref"])
        except Exception as e:  # noqa: BLE001
            print(f"[paylink] 조회 실패 ref={link['ref']}: {e}", file=sys.stderr)
            row = None
        status = (row or {}).get("status")
        if status == ordering.CANCELLED:
            raise paylink.LinkError("취소된 링크입니다. 담당자에게 문의해 주세요.", 410)
        # 결제요청 상태가 아니면 이미 결제된 것이다(제작대기든 제작 중이든 고객에겐 같다).
        out["paid"] = bool(row) and status != ordering.REQUESTED
        return send_json(self, out)

    # ── 고객: 결제 → 결제완료(제작대기) ─────────────────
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

        # 결제요청 상태인 링크만 결제한다 — 취소됐거나 이미 결제됐으면 승인하지 않는다.
        row = ordering.find_order(ref)
        if not row or row.get("status") == ordering.CANCELLED:
            return send_json(self, {"error": "쓸 수 없는 링크입니다. 담당자에게 문의해 주세요."}, 410)
        if row.get("status") != ordering.REQUESTED:
            return send_json(self, {"error": "이미 결제가 완료된 링크입니다.", "alreadyPaid": True,
                                    "orderRef": ref}, 409)

        # 보관 PDF 가 있는지 — 없으면 나중에 인쇄할 수 없으니 돈을 받지 않는다.
        paths = [p for h in paylink.held_volumes(link) for p in (h["path"], h["coverPath"])]
        missing_files = [p for p in paths if not storage.exists(p)]
        if missing_files:
            print(f"[paylink] 보관 PDF 없음 ref={ref}: {missing_files}", file=sys.stderr)
            return send_json(self, {
                "error": "인쇄 파일을 확인하지 못해 결제를 진행하지 않았습니다. "
                         "결제되지 않았으니 안심하시고, 담당자에게 문의해 주세요.",
            }, 409)

        payment = None
        if payment_key:
            try:
                payment = ordering.toss_confirm(payment_key, ref, link["amount"])
            except Exception as e:  # noqa: BLE001
                print(f"[paylink] 결제 승인 실패 ref={ref}: {e}", file=sys.stderr)
                return send_json(self, {"error": f"결제 승인에 실패했습니다. {e}"}, 402)

        try:
            if not ordering.mark_paid(ref, shipping, (payment or {}).get("approvedAt")):
                # 승인 사이에 취소되는 등 결제요청 상태가 아니게 됐다. 결제는 됐으니 사람이 본다.
                raise RuntimeError("결제요청 상태가 아니어서 갱신된 행이 없음")
        except Exception as e:  # noqa: BLE001
            # 결제는 됐는데 기록을 못 고쳤다 — 사람이 봐야 한다. 다시 결제하지 않게 알린다.
            print(f"[paylink] 결제완료 기록 실패 ref={ref} paid={bool(payment)}: {e}", file=sys.stderr)
            return send_json(self, {
                "error": "결제는 완료되었지만 주문 접수가 지연되고 있습니다. 담당자가 확인 후 연락드립니다.",
                "orderRef": ref, "needsManualAction": True,
            }, 502)

        print(f"[paylink] 결제완료 ref={ref} paid={bool(payment)} amount={link['amount']}", file=sys.stderr)
        view = paylink.public_view(link)
        if payment is not None:
            # 실제 결제가 됐을 때만 — 테스트(Sandbox) 주문엔 보내지 않는다.
            product_name = ordering.book_product_name(
                [p["name"] for p in view["people"]], sum(len(p.get("volumes") or []) for p in view["people"]))
            ordering.send_paid_alimtalk(shipping.get("recipientName"), shipping.get("recipientPhone"), product_name)
            ordering.notify_paid_telegram(ref, shipping, product_name, link["amount"])
        return send_json(self, {
            "ok": True, "orderRef": ref, "saved": True, "paid": payment is not None,
            "people": view["people"], "totalAmount": link["amount"],
            "receiptUrl": (payment or {}).get("receiptUrl"),
        })

    # ── 고객: /shop 주문조회 ─────────────────────────────
    def _lookup(self, body):
        """받는 분 이름 + 연락처가 둘 다 맞는 최근 30일 일기책 주문(shop-lookup-orders 와 같은 조건)."""
        name = str(body.get("name") or "").strip()
        phone = paylink.digits(body.get("phone"))
        if not name or len(name) > 50 or not (9 <= len(phone) <= 15):
            return send_json(self, {"error": "이름과 연락처를 입력해 주세요."}, 400)
        try:
            rows = ordering.lookup_orders(_env(), name, phone)
        except Exception as e:  # noqa: BLE001
            print(f"[paylink] 주문조회 실패: {e}", file=sys.stderr)
            return send_json(self, {"orders": []})
        orders = [e for e in (paylink.lookup_entry(r) for r in rows) if e]
        return send_json(self, {"orders": orders})
