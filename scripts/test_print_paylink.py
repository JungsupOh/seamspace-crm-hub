#!/usr/bin/env python3
"""
결제 링크 검증 — 관리자가 만든 PDF 를 고객이 결제·주문하게 보내는 링크.

**지켜야 하는 것**
  · 금액은 서버가 페이지 수로 다시 매긴다. 화면이 보낸 값은 쓰지 않는다.
  · 링크에는 **보관된 PDF**(스위트북 책 번호가 아니라)가 묶인다. 결제 전엔 스위트북에 아무것도 없다.
  · 다른 사람 PDF 경로를 끼워 넣을 수 없다.
  · 링크·관리자 표는 서로 바꿔 쓸 수 없고, 고치면 서명이 깨진다. 만료되면 410.
  · 고객 화면 응답에 아이디·PDF 경로가 나가지 않는다.

외부 라이브러리 없이 돈다(pricing·session·paylink 는 표준 라이브러리만 쓴다).
"""

import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "api", "print"))
os.environ["PRINT_SESSION_SECRET"] = "test-secret-for-unit-test"

from _lib import paylink, pricing, session  # noqa: E402

FAILS = []


def check(label, got, want):
    if got == want:
        print(f"  ok   {label}  ({got!r})")
    else:
        print(f"  FAIL {label}  {got!r} (기대 {want!r})")
        FAILS.append(label)


def raises(label, fn, cls, contains=""):
    try:
        fn()
    except cls as e:
        ok = contains in str(e)
        print(f"  {'ok  ' if ok else 'FAIL'} {label}  ({e})")
        if not ok:
            FAILS.append(label)
        return e
    print(f"  FAIL {label}  예외가 나지 않았다")
    FAILS.append(label)


def vol(user, no, pages, stamp="20261207"):
    return {"volume": no, "from": "2026-03", "to": "2026-12", "pages": pages, "blanks": 0,
            "price": 1,   # 화면이 보낸 가격 — 무시돼야 한다
            "held": {"path": f"{user}/{stamp}{no}_inner.pdf", "coverPath": f"{user}/{stamp}{no}_cover.pdf",
                     "pages": pages, "title": f"{user} 책", "ref": f"PRINT-{user}-{no}-{stamp}"}}


def person(user, *vols, secret=True):
    return {"username": user, "name": f"{user}이름", "includeSecret": secret, "volumes": list(vols)}


print("가격은 서버가 다시 매긴다")
people, product, ship, amount, books = paylink.build([
    person("a", vol("a", 1, 50)),
    person("b", vol("b", 1, 200), vol("b", 2, 120)),
])
want = (pricing.price_for(50, "sweetbook") + pricing.price_for(200, "sweetbook")
        + pricing.price_for(120, "sweetbook", first=False))
check("상품 금액 = 권마다 price_for (2권째는 낮은 기본료)", product, want)
check("배송비는 한 번", ship, pricing.shipping_fee("sweetbook"))
check("합계", amount, want + ship)
check("권 수", books, 3)
check("화면이 보낸 가격(1원)은 안 쓴다", people[0]["v"][0]["pr"] != 1, True)
check("보관 PDF 경로가 묶인다", people[1]["v"][1]["ip"], "b/202612072_inner.pdf")

print("\n막아야 하는 입력")
raises("빈 묶음", lambda: paylink.build([]), paylink.LinkError, "없습니다")
raises("PDF 보관 정보 없음", lambda: paylink.build([person("a", {"volume": 1, "pages": 50})]),
       paylink.LinkError, "보관되지 않은")
raises("남의 PDF 경로", lambda: paylink.build([person("a", vol("b", 1, 50))]),
       paylink.LinkError, "경로가 올바르지 않습니다")
raises("같은 책 두 번", lambda: paylink.build([person("a", vol("a", 1, 50), vol("a", 1, 50))]),
       paylink.LinkError, "두 번")
raises("같은 사람 두 번", lambda: paylink.build([person("a", vol("a", 1, 50)), person("a", vol("a", 2, 50))]),
       paylink.LinkError, "두 번")
raises("제작 불가 페이지(40p)", lambda: paylink.build([person("a", vol("a", 1, 40))]),
       paylink.LinkError, "제작할 수 없습니다")
bad = vol("a", 1, 60)
bad["held"]["pages"] = 58
raises("페이지 수가 보관 PDF 와 다름", lambda: paylink.build([person("a", bad)]),
       paylink.LinkError, "다릅니다")

print("\n서명된 링크")
token = session.make_paylink("MD261207-ABCD", "sandbox", people, product, ship, amount)
link = session.read_paylink(token)
check("주문번호", link["ref"], "MD261207-ABCD")
check("금액", link["amount"], amount)
check("만든 시각이 들어 있다", abs(link["createdAt"] - time.time()) < 5, True)
check("만료 7일", abs(link["exp"] - time.time() - 7 * 86400) < 5, True)
body, _, sig = token.rpartition(".")
raises("고치면 서명이 깨진다", lambda: session.read_paylink(body[:-2] + "AA." + sig),
       session.SessionError, "올바르지 않습니다")
raises("관리자 표를 링크 자리에", lambda: session.read_paylink(session.make_admin("admin")),
       session.SessionError, "올바르지 않습니다")
raises("링크를 관리자 표 자리에", lambda: session.read_admin(token), session.SessionError)
check("관리자 표 왕복", session.read_admin(session.make_admin("boss")), "boss")

old_ttl = session.PAYLINK_TTL
session.PAYLINK_TTL = -1
expired = session.make_paylink("MD1", "sandbox", people, product, ship, amount)
session.PAYLINK_TTL = old_ttl
e = raises("만료된 링크", lambda: session.read_paylink(expired), session.SessionError, "만료")
check("만료는 410", getattr(e, "status", None), 410)

print("\n결제 후 올릴 순서")
held = paylink.held_volumes(link)
check("권 순서대로", [h["path"] for h in held],
      ["a/202612071_inner.pdf", "b/202612071_inner.pdf", "b/202612072_inner.pdf"])
check("판형은 스위트북 A5", held[0]["spec"], pricing.VENDORS["sweetbook"]["spec"])
check("멱등 키 = PDF 를 만들 때 정한 ref", held[2]["ref"], "PRINT-b-2-20261207")

print("\n고객 화면 응답")
view = paylink.public_view(link)
flat = repr(view)
check("아이디가 안 나간다", "'a'" in flat or "b/2026" in flat, False)
check("PDF 경로가 안 나간다", "inner.pdf" in flat, False)
check("이름·권 구성은 나간다", [p["name"] for p in view["people"]], ["a이름", "b이름"])
check("금액", view["totalAmount"], amount)

print("\n주문 기록 맥락")
ctx = paylink.order_context(link, ["bk1", "bk2", "bk3"])
check("아이디를 쉼표로", ctx["username"], "a,b")
check("권마다 만든 책 번호", [v["bookUid"] for v in ctx["volumes"]], ["bk1", "bk2", "bk3"])
check("권마다 보관 PDF 경로", ctx["volumes"][2]["pdfPath"], "b/202612072_inner.pdf")
check("bookUids", ctx["bookUids"], ["bk1", "bk2", "bk3"])
check("금액", (ctx["productAmount"], ctx["shippingFee"], ctx["totalAmount"]), (product, ship, amount))

print("\n행 → 제작 요청·링크 다시 서명 (왕복)")
ctx0 = paylink.order_context(link)
row = {"volumes": ctx0["volumes"], "product_amount": ctx0["productAmount"],
       "shipping_fee": ctx0["shippingFee"], "total_amount": ctx0["totalAmount"]}
check("결제요청 땐 책 번호 없음", ctx0["bookUids"], [])
check("결제 링크 표시", all(v["payLink"] for v in ctx0["volumes"]), True)
held_rows = paylink.held_from_row(row)
check("보관 PDF 그대로", [(h["path"], h["ref"]) for h in held_rows],
      [(h["path"], h["ref"]) for h in paylink.held_volumes(link)])
p2, pr2, sh2, am2 = paylink.link_from_row(row)
again = session.read_paylink(session.make_paylink("MD261207-ABCD", "sandbox", p2, pr2, sh2, am2))
check("다시 서명한 링크 = 원래 링크(사람·권·금액)",
      (again["people"], again["amount"]), (link["people"], link["amount"]))
raises("보관 정보 없는 행은 제작 요청 불가",
       lambda: paylink.held_from_row({"volumes": [{"volume": 1, "name": "x"}]}), paylink.LinkError, "보관 PDF")

print("\n결제 후 책 올리기 (publish_held) — reportlab 필요")
try:
    from _lib import bookbuild, sweetbook  # noqa: E402
except ImportError as e:
    print(f"  skip ({e})")
else:
    calls = []
    downloaded = []
    real = (bookbuild.storage.download_pdf, sweetbook.create_book, sweetbook.upload_pdf, sweetbook.finalize)
    bookbuild.storage.download_pdf = lambda path: downloaded.append(path) or b"%PDF"

    def create_book(spec, title, pages, ref, idempotency_key=None):
        calls.append(("create", idempotency_key, pages))
        return {"bookUid": "bk-" + ref}

    state = {"conflict": False}

    def upload_pdf(uid, kind, data, replace=False):
        calls.append(("upload", kind))
        if state["conflict"] and kind == "cover":
            raise sweetbook.SweetbookError("이미 있음", status=409)

    sweetbook.create_book, sweetbook.upload_pdf = create_book, upload_pdf
    sweetbook.finalize = lambda uid: calls.append(("finalize", uid))
    try:
        h = held[0]
        check("책 번호", bookbuild.publish_held(h), "bk-" + h["ref"])
        check("보관 PDF 둘 다 내려받는다", downloaded, [h["path"], h["coverPath"]])
        check("생성 → 표지 → 내지 → 최종화",
              [c[0] if c[0] != "upload" else c[1] for c in calls],
              ["create", "cover", "contents", "finalize"])
        check("멱등 키로 책을 만든다", calls[0][1], h["ref"])

        # 재시도 — 표지가 이미 올라가 있으면(409) 건너뛰고 끝까지 간다
        calls.clear(); state["conflict"] = True
        check("재시도해도 같은 책", bookbuild.publish_held(h), "bk-" + h["ref"])
        check("409 를 넘기고 최종화까지", calls[-1][0], "finalize")

        # 다른 오류는 올린다 — 결제 승인으로 넘어가면 안 된다
        def boom(uid, kind, data, replace=False):
            raise sweetbook.SweetbookError("서버 오류", status=500)
        sweetbook.upload_pdf = boom
        raises("업로드 실패는 예외", lambda: bookbuild.publish_held(h), sweetbook.SweetbookError, "서버 오류")
    finally:
        (bookbuild.storage.download_pdf, sweetbook.create_book,
         sweetbook.upload_pdf, sweetbook.finalize) = real

print()
if FAILS:
    print(f"실패 {len(FAILS)}건: {FAILS}")
    sys.exit(1)
print("전부 통과")
