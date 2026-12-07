#!/usr/bin/env python3
"""
결제 링크 결제 흐름(api/print/paylink.py _place) — 네트워크 없이 가짜로 순서를 본다.

**지켜야 하는 순서**: 보관 PDF 로 책 올리기 → 토스 승인 → 스위트북 주문 → 기록.
  · 책 올리기가 실패하면 **토스 승인을 부르지 않는다**(고객 돈이 안 빠진다).
  · 결제가 먼저다. 충전금이 모자라 주문이 402 로 거절돼도 결제는 그대로 두고
    '제작 대기'(AWAITING_CREDIT)로 보관한다 — 관리자가 충전 뒤 제작 넣기.
  · 운영(live)에서 결제 없이 주문할 수 없다.
  · 이미 주문된 링크는 다시 결제되지 않는다.
  · 토스 orderId 는 링크 주문번호와 같아야 하고, 금액은 링크 금액이어야 한다.

reportlab 이 필요하다(bookbuild 가 렌더러를 import 한다).
"""

import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "api", "print")
sys.path.insert(0, ROOT)
os.environ["PRINT_SESSION_SECRET"] = "test-secret-for-unit-test"

from _lib import bookbuild, ordering, paylink, session, sweetbook  # noqa: E402

spec = importlib.util.spec_from_file_location("paylink_endpoint", os.path.join(ROOT, "paylink.py"))
ep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ep)

FAILS = []


def check(label, got, want):
    if got == want:
        print(f"  ok   {label}  ({got!r})")
    else:
        print(f"  FAIL {label}  {got!r} (기대 {want!r})")
        FAILS.append(label)


people, product, ship, amount, _ = paylink.build([{
    "username": "a", "name": "가", "includeSecret": True,
    "volumes": [{"volume": 1, "from": "2026-01", "to": "2026-06", "pages": 60, "blanks": 0,
                 "held": {"path": "a/1_inner.pdf", "coverPath": "a/1_cover.pdf", "pages": 60,
                          "title": "t", "ref": "PRINT-a-1"}}],
}])
SHIP = {"recipientName": "홍", "recipientPhone": "010-1111-2222", "postalCode": "12345", "address1": "대전"}


def run(env="live", body=None, already=False, credit=True, publish_ok=True, link_env=None, order_err=None):
    log = []
    out = {}
    token = session.make_paylink("MD261207-TEST", link_env or env, people, product, ship, amount)
    sweetbook.is_live = lambda: env == "live"
    ordering.find_order = lambda ref: {"status": "PAID"} if already else None

    def publish(h):
        log.append("publish")
        if not publish_ok:
            raise RuntimeError("업로드 실패")
        return "bk1"

    def create_order(uids, s, external_ref=None, idempotency_key=None):
        log.append(("order", tuple(uids), idempotency_key))
        if not credit:
            raise sweetbook.SweetbookError("충전금 부족", status=402)
        if order_err:
            raise sweetbook.SweetbookError("서버 오류", status=order_err)
        return {"orderUid": "o1", "orderStatus": "PAID"}

    bookbuild.publish_held = publish
    ordering.toss_confirm = lambda k, o, a: log.append(("confirm", o, a)) or {"receiptUrl": "r"}
    sweetbook.create_order = create_order
    ordering.save_order = lambda ref, order, s, ctx, live, status=None: log.append(
        ("save", ref, ctx["bookUids"], status, order is None))
    ep.send_json = lambda h, payload, status=200: out.update(status=status, body=payload)
    h = ep.handler.__new__(ep.handler)
    b = {"action": "place", "t": token, "shipping": SHIP}
    b.update(body or {})
    try:
        h._place(b)
    except session.SessionError as e:
        out.update(status=e.status, body={"error": str(e)})
    except paylink.LinkError as e:
        out.update(status=e.status, body={"error": str(e)})
    return out, log


PAY = {"paymentKey": "pk", "orderId": "MD261207-TEST", "amount": amount}

print("운영 · 정상 결제")
out, log = run(body=PAY)
check("성공", out["status"], 200)
check("순서: 올리기 → 승인 → 주문 → 기록", [x if isinstance(x, str) else x[0] for x in log],
      ["publish", "confirm", "order", "save"])
check("승인은 링크 주문번호·링크 금액으로", log[1], ("confirm", "MD261207-TEST", amount))
check("주문 멱등 키 = 링크 주문번호", log[2][2], "MD261207-TEST")
check("기록에 만든 책 번호", log[3][2], ["bk1"])
check("대기 아님", out["body"]["queued"], False)

print("\n운영 · 결제 없이 주문 시도")
out, log = run(body={})
check("402", out["status"], 402)
check("아무것도 안 한다", log, [])

print("\n충전금 부족 — 결제 먼저, 주문은 대기")
out, log = run(body=PAY, credit=False)
check("고객에겐 성공", out["status"], 200)
check("queued", out["body"]["queued"], True)
check("결제는 승인됐다", any(isinstance(x, tuple) and x[0] == "confirm" for x in log), True)
check("AWAITING_CREDIT 로 기록 (스위트북 주문 없음)", log[-1][3:], ("AWAITING_CREDIT", True))

print("\n그 밖의 주문 실패 — 역시 대기로 보관")
out, log = run(body=PAY, order_err=500)
check("고객에겐 성공", out["status"], 200)
check("ORDER_FAILED 로 기록", log[-1][3], "ORDER_FAILED")

print("\n책 올리기 실패")
out, log = run(body=PAY, publish_ok=False)
check("502", out["status"], 502)
check("승인으로 안 넘어간다", log, ["publish"])

print("\n이미 주문된 링크")
out, log = run(body=PAY, already=True)
check("409", out["status"], 409)
check("alreadyPaid", out["body"].get("alreadyPaid"), True)
check("아무것도 안 한다", log, [])

print("\n결제 정보가 링크와 다름")
out, log = run(body={**PAY, "orderId": "OTHER"})
check("주문번호 다르면 400", out["status"], 400)
out, log = run(body={**PAY, "amount": amount - 1000})
check("금액 다르면 409", out["status"], 409)
check("아무것도 안 한다", log, [])

print("\n테스트(Sandbox)")
out, log = run(env="sandbox", body={})
check("결제 없이 주문", out["status"], 200)
check("승인 없음", any(isinstance(x, tuple) and x[0] == "confirm" for x in log), False)
out, log = run(env="sandbox", body=PAY)
check("Sandbox 에서 결제키가 오면 거부", out["status"], 400)

print("\n환경이 바뀐 링크 (Sandbox 에서 만든 링크를 운영에서)")
out, log = run(env="live", link_env="sandbox", body=PAY)
check("410", out["status"], 410)

print("\n배송지 빠짐")
out, log = run(body={**PAY, "shipping": {}})
check("400", out["status"], 400)

print()
if FAILS:
    print(f"실패 {len(FAILS)}건: {FAILS}")
    sys.exit(1)
print("전부 통과")
