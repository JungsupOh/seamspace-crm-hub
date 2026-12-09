#!/usr/bin/env python3
"""
결제 링크 흐름(api/print/paylink.py) — 네트워크 없이 가짜 DB·가짜 스위트북으로 단계를 본다.

**지켜야 하는 것**
  · 링크 만들기 = 결제요청 행(PAYMENT_REQUESTED)
  · 고객 결제 = 상태 확인 → 보관 PDF 확인 → 토스 승인 → 결제완료(AWAITING_PRODUCTION).
    **스위트북은 한 번도 부르지 않는다.** 취소·이미 결제·파일 없음이면 승인하지 않는다.
  · 운영(live)에서 결제 없이 결제완료가 될 수 없다.
  · 직원 [제작 요청] = 보관 PDF → 스위트북 책(BOOKS_READY). [주문 넣기] = 충전금이 모자라면
    주문하지 않고, 충분하면 주문(멱등 키 = 주문번호) → 제작요청완료.
  · 링크는 짧다(주문번호.서명) — 내용은 행에서 읽는다. 서명이 틀리면 열리지 않는다. 옛 긴 링크도 열린다.
  · [링크 다시 복사] 는 같은 링크.
  · 결제 직후 알림톡 1건 + 직원 텔레그램 1건 (실패해도 결제는 성공).
  · 제작 요청 확인 창(detail) = 배송지·결제·권 구성 + 충전금. /shop 주문조회(lookup) = 이름+연락처 둘 다 맞아야.

reportlab 이 필요하다(bookbuild 가 렌더러를 import 한다).
"""

import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "api", "print")
sys.path.insert(0, ROOT)
os.environ["PRINT_SESSION_SECRET"] = "test-secret-for-unit-test"
os.environ["PRINT_ADMIN_USERNAMES"] = "boss"
os.environ["SUPABASE_URL"] = "https://db.example"
os.environ["SUPABASE_SERVICE_ROLE_KEY"] = "service-key"

from _lib import bookbuild, ordering, paylink, pricing, session, storage, sweetbook  # noqa: E402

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


# ── 가짜 세상 ─────────────────────────────────────────
DB = {}          # order_ref -> row
ALIM = []        # 보낸 알림톡 본문
TG = []          # 보낸 텔레그램 본문
LOG = []
WORLD = {"env": "live", "files": True, "credit": True, "publish_ok": True}


def fake_save(ref, order, shipping, ctx, live, status=None):
    DB[ref] = {"order_ref": ref, "status": status, "vendor_env": "live" if live else "sandbox",
               "vendor_order_uid": None, "volumes": ctx["volumes"], "book_uids": ctx["bookUids"],
               "diary_name": ctx["name"], "product_amount": ctx["productAmount"],
               "shipping_fee": ctx["shippingFee"], "total_amount": ctx["totalAmount"],
               "recipient_name": "", "recipient_phone": ""}


def fake_patch(ref, fields, only_status=None):
    row = DB.get(ref)
    if not row or (only_status and row["status"] not in only_status):
        return 0
    row.update(fields)
    return 1


def install():
    sweetbook.is_live = lambda: WORLD["env"] == "live"
    ordering.save_order = fake_save
    ordering._patch = fake_patch
    ordering.find_order = lambda ref: DB.get(ref)

    def lists(env):
        rows = [r for r in DB.values() if r["vendor_env"] == env]
        return {"requested": [r for r in rows if r["status"] == "PAYMENT_REQUESTED"],
                "waiting": [r for r in rows if r["status"] in ordering.WAITING_STATUSES and not r["vendor_order_uid"]],
                "done": [r for r in rows if r["vendor_order_uid"]]}
    ordering.list_paylink_orders = lists
    ordering.new_order_ref = lambda: "MD261208-TEST"
    storage.exists = lambda p: WORLD["files"]
    ALIM.clear(); TG.clear()

    class Res:
        def __init__(self, ok): self.ok, self.status_code, self.text = ok, 200 if ok else 500, ""

    def post(url, json=None, timeout=None, data=None, headers=None):
        if "notify-telegram" in url:
            import json as _j
            TG.append(_j.loads(data)["text"])
            if WORLD.get("tg_fail"):
                raise RuntimeError("텔레그램 실패")
            return Res(True)
        ALIM.append(json)
        if WORLD.get("alim_fail"):
            raise RuntimeError("iptime 연결 실패")
        return Res(True)
    ordering.requests.post = post
    ordering.toss_confirm = lambda k, o, a: LOG.append(("confirm", o, a)) or {"approvedAt": "2026-12-08T10:00:00+09:00"}

    def publish(h):
        LOG.append(("publish", h["ref"]))
        if not WORLD["publish_ok"]:
            raise RuntimeError("업로드 실패")
        return "bk-" + h["ref"]

    def estimate(uids):
        LOG.append(("estimate", tuple(uids)))
        return {"paidCreditAmount": 15400, "creditBalance": 999999 if WORLD["credit"] else 1000,
                "creditSufficient": WORLD["credit"]}

    def create_order(uids, s, external_ref=None, idempotency_key=None):
        LOG.append(("order", tuple(uids), idempotency_key, s["recipientName"]))
        return {"orderUid": "o1", "orderStatus": "PAID", "totalAmount": 15400.0}

    bookbuild.publish_held = publish
    sweetbook.estimate = estimate
    sweetbook.create_order = create_order
    sweetbook.credits = lambda: {"balance": 40370.0, "env": "live", "currency": "KRW"}
    sweetbook.book_spec = lambda uid: {"priceBase": 11900.0, "pricePerIncrement": 200.0, "pageMin": 50, "pageIncrement": 2}

    def lookup(env, name, digits):
        LOG.append(("lookup", env, name, digits))
        return [r for r in DB.values() if r["vendor_env"] == env and r["recipient_name"] == name
                and paylink.digits(r["recipient_phone"]) == digits]
    ordering.lookup_orders = lookup


def call(action, **body):
    out = {}
    ep.send_json = lambda h, payload, status=200: out.update(status=status, body=payload)
    h = ep.handler.__new__(ep.handler)
    import io, json
    raw = json.dumps({"action": action, **body}).encode()
    h.headers = {"Content-Length": str(len(raw))}
    h.rfile = io.BytesIO(raw)
    h.do_POST()
    return out


def sweetbook_calls():
    return [x for x in LOG if x[0] in ("publish", "estimate", "order")]


install()
ADMIN = session.make_admin("boss")
PEOPLE = [{"username": "a", "name": "가", "includeSecret": True,
           "volumes": [{"volume": 1, "from": "2026-01", "to": "2026-06", "pages": 60, "blanks": 0,
                        "held": {"path": "a/1_inner.pdf", "coverPath": "a/1_cover.pdf", "pages": 60,
                                 "title": "가 책", "ref": "PRINT-a-1"}}]}]
SHIP = {"recipientName": "홍", "recipientPhone": "010-1111-2222", "postalCode": "12345", "address1": "대전"}


def fresh():
    DB.clear(); LOG.clear(); ALIM.clear(); TG.clear()
    WORLD.update(env="live", files=True, credit=True, publish_ok=True, alim_fail=False, tg_fail=False)
    r = call("create", adminTicket=ADMIN, people=PEOPLE)
    return r["body"]


print("결제요청")
made = fresh()
check("링크 생성", "token" in made, True)
check("결제요청 행", DB["MD261208-TEST"]["status"], "PAYMENT_REQUESTED")
check("행에 보관 PDF 정보", DB["MD261208-TEST"]["volumes"][0]["pdfPath"], "a/1_inner.pdf")
check("관리자 표 없으면 401", call("create", people=PEOPLE)["status"], 401)
amount = made["totalAmount"]
PAY = {"paymentKey": "pk", "orderId": "MD261208-TEST", "amount": amount}

print("\n짧은 링크")
check("주문번호.서명 (짧다)", (made["token"].startswith("MD261208-TEST."), len(made["token"]) <= 30), (True, True))
v = call("view", t=made["token"])
check("링크 열기", (v["status"], v["body"]["totalAmount"], v["body"]["paid"]), (200, amount, False))
check("권 구성은 행에서", v["body"]["people"][0]["volumes"][0]["pages"], 60)
check("아이디·PDF 경로는 고객 화면에 없음", "a/1_inner.pdf" in str(v["body"]) or '"a"' in str(v["body"]), False)
check("서명 틀리면 400", call("view", t="MD261208-TEST.AAAAAAAAAAAA")["status"], 400)
check("주문번호만으로는 400", call("view", t="MD261208-TEST")["status"], 400)
check("없는 주문번호 404", call("view", t=session.make_short_paylink("MD261208-NONE"))["status"], 404)
row = DB["MD261208-TEST"]
old = session.make_paylink("MD261208-TEST", "live", *paylink.link_from_row(row))
check("옛 긴 링크도 열림", call("view", t=old)["status"], 200)

print("\n링크 다시 복사")
r = call("relink", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("같은 링크", r["body"]["token"], made["token"])

print("\n고객 결제 → 결제완료(제작대기)")
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("성공", r["status"], 200)
check("결제완료(제작대기)", DB["MD261208-TEST"]["status"], "AWAITING_PRODUCTION")
check("배송지 기록", DB["MD261208-TEST"]["recipient_name"], "홍")
check("승인은 링크 주문번호·금액", [x for x in LOG if x[0] == "confirm"], [("confirm", "MD261208-TEST", amount)])
check("스위트북 호출 없음", sweetbook_calls(), [])
check("고객 화면: 결제됨", call("view", t=made["token"])["body"]["paid"], True)
check("결제완료 알림톡 1건", len(ALIM), 1)
check("직원 텔레그램 1건", len(TG), 1)
check("텔레그램: 주문번호·받는 분·금액·주소",
      all(x in TG[0] for x in ("MD261208-TEST", "홍 / 010-1111-2222", f"{amount:,}원", "대전")), True)
check("알림톡: 템플릿·받는 분·연락처", (ALIM[0]["tpl_code"], ALIM[0]["name"], ALIM[0]["phone"]),
      ("UH_5411", "홍", "010-1111-2222"))
check("알림톡: 상품명", ALIM[0]["product_name"], "마음일기 일기책 (가님)")
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("두 번째 결제는 409", r["status"], 409)
check("두 번째 결제엔 알림톡·텔레그램 없음", (len(ALIM), len(TG)), (1, 1))
check("다시 승인하지 않는다", len([x for x in LOG if x[0] == "confirm"]), 1)

print("\n결제 막는 경우")
made = fresh(); WORLD["files"] = False
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("보관 PDF 없으면 409", r["status"], 409)
check("승인 안 함", [x for x in LOG if x[0] == "confirm"], [])
made = fresh()
check("결제 없이(live) 402", call("place", t=made["token"], shipping=SHIP)["status"], 402)
call("cancel", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("취소 → CANCELLED", DB["MD261208-TEST"]["status"], "CANCELLED")
check("취소된 링크 결제 410", call("place", t=made["token"], shipping=SHIP, **PAY)["status"], 410)
check("취소된 링크 열기 410", call("view", t=made["token"])["status"], 410)
check("승인 안 함", [x for x in LOG if x[0] == "confirm"], [])
made = fresh()
check("주문번호 다르면 400", call("place", t=made["token"], shipping=SHIP, **{**PAY, "orderId": "X"})["status"], 400)
check("금액 다르면 409", call("place", t=made["token"], shipping=SHIP, **{**PAY, "amount": 1})["status"], 409)

print("\n직원: [제작 요청] → [주문 넣기]")
made = fresh()
call("place", t=made["token"], shipping=SHIP, **PAY)
check("BOOKS_READY 전엔 주문 넣기 불가", call("submit", adminTicket=ADMIN, orderRef="MD261208-TEST")["status"], 409)
d = call("detail", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("확인 창: 배송지·결제금액", (d["status"], d["body"]["address1"], d["body"]["recipientPhone"], d["body"]["totalAmount"]),
      (200, "대전", "010-1111-2222", amount))
check("확인 창: 충전금·환경", d["body"]["credit"], {"balance": 40370, "env": "live", "error": None})
check("확인 창: 올리기 전 예상 원가(가격표)", (d["body"]["estimatedCost"], d["body"]["margin"]),
      (pricing.estimate_cost([60]), amount - pricing.estimate_cost([60])))
_orig = sweetbook.credits
def _mismatch():
    raise sweetbook.SweetbookError("스위트북 요청 실패 — Forbidden: 환경 불일치: 호출 도메인과 API Key의 환경", status=403)
sweetbook.credits = _mismatch
d2 = call("detail", adminTicket=ADMIN, orderRef="MD261208-TEST")["body"]["credit"]
check("키 환경이 다르면 이유를 알려 줌", (d2["balance"], "운영(live) 키가 아닙니다" in (d2["error"] or "")), (None, True))
sweetbook.credits = _orig
check("확인 창: 권 구성", d["body"]["volumes"][0]["pages"], 60)
check("확인 창: 올리기 전엔 견적 없음", "creditNeeded" in d["body"], False)
check("확인 창은 관리자만", call("detail", orderRef="MD261208-TEST")["status"], 401)
r = call("prepare", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("제작 요청 성공", r["status"], 200)
d = call("detail", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("확인 창: 올린 뒤엔 원가·차익", (d["body"]["creditNeeded"], d["body"]["margin"]), (15400, amount - 15400))
check("BOOKS_READY", DB["MD261208-TEST"]["status"], "BOOKS_READY")
check("책 번호 기록", DB["MD261208-TEST"]["book_uids"], ["bk-PRINT-a-1"])
check("원가·잔액 돌려줌", (r["body"]["creditNeeded"], r["body"]["creditSufficient"]), (15400, True))

st = call("stages", adminTicket=ADMIN)["body"]
check("단계 목록: 제작대기 1건", len(st["waiting"]), 1)
check("제작대기 차익 = 판매가 - 원가", st["waiting"][0]["margin"], amount - 15400)

WORLD["credit"] = False
r = call("submit", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("충전금 부족 → 402", r["status"], 402)
check("주문하지 않는다", [x for x in LOG if x[0] == "order"], [])
check("상태 그대로", DB["MD261208-TEST"]["status"], "BOOKS_READY")

WORLD["credit"] = True
r = call("submit", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("충전 후 주문 성공", r["status"], 200)
order = [x for x in LOG if x[0] == "order"][0]
check("주문: 책·멱등 키·받는 분", order[1:], (("bk-PRINT-a-1",), "MD261208-TEST", "홍"))
check("제작요청완료 기록", (DB["MD261208-TEST"]["vendor_order_uid"], DB["MD261208-TEST"]["vendor_cost"]), ("o1", 15400))
st = call("stages", adminTicket=ADMIN)["body"]
check("단계 목록: 제작요청완료 1건·제작대기 0건", (len(st["done"]), len(st["waiting"])), (1, 0))
check("다시 누르면 409 (이미 넘어감)", call("submit", adminTicket=ADMIN, orderRef="MD261208-TEST")["status"], 409)

print("\n[제작 주문 넣기] — 올리기 + 주문 한 번에")
made = fresh()
call("place", t=made["token"], shipping=SHIP, **PAY)
r = call("produce", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("한 번에 성공", (r["status"], r["body"].get("saved")), (200, True))
check("올리고 → 견적 → 주문 순서", [x[0] for x in sweetbook_calls()], ["publish", "estimate", "order"])
check("제작요청완료", DB["MD261208-TEST"]["vendor_order_uid"], "o1")
made = fresh(); WORLD["credit"] = False
call("place", t=made["token"], shipping=SHIP, **PAY)
r = call("produce", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("충전금 부족 → 402, 주문 안 함", (r["status"], [x for x in LOG if x[0] == "order"]), (402, []))
check("책은 올려 둠", DB["MD261208-TEST"]["status"], "BOOKS_READY")
WORLD["credit"] = True; LOG.clear()
r = call("produce", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("충전 후 다시 누르면 주문만 (다시 안 올림)", (r["status"], [x[0] for x in sweetbook_calls()]), (200, ["estimate", "order"]))

print("\n제작 요청 실패")
made = fresh()
call("place", t=made["token"], shipping=SHIP, **PAY)
WORLD["publish_ok"] = False
check("502", call("prepare", adminTicket=ADMIN, orderRef="MD261208-TEST")["status"], 502)
check("제작대기 그대로", DB["MD261208-TEST"]["status"], "AWAITING_PRODUCTION")

print("\n알림톡 실패")
made = fresh(); WORLD["alim_fail"] = True
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("알림톡이 실패해도 결제는 성공", (r["status"], DB["MD261208-TEST"]["status"]), (200, "AWAITING_PRODUCTION"))
made = fresh(); WORLD["tg_fail"] = True
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("텔레그램이 실패해도 결제는 성공", (r["status"], DB["MD261208-TEST"]["status"]), (200, "AWAITING_PRODUCTION"))

print("\n[결제완료 처리] — 카드가 아닌 결제(계좌이체 등)를 직원이 확인")
made = fresh()
mp = lambda **b: call("markpaid", adminTicket=ADMIN, orderRef="MD261208-TEST", **b)
check("관리자 표 없으면 401", call("markpaid", orderRef="MD261208-TEST", shipping=SHIP)["status"], 401)
check("배송지 빠지면 400", mp(shipping={**SHIP, "address1": ""})["status"], 400)
check("400 이면 그대로 결제요청", DB["MD261208-TEST"]["status"], "PAYMENT_REQUESTED")
WORLD["files"] = False
check("보관 PDF 없으면 409", mp(shipping=SHIP)["status"], 409)
WORLD["files"] = True
r = mp(shipping=SHIP, method="계좌이체", note="입금자 테바")
check("결제완료(제작대기)로", (r["status"], DB["MD261208-TEST"]["status"]), (200, "AWAITING_PRODUCTION"))
check("배송지 기록", (DB["MD261208-TEST"]["recipient_name"], DB["MD261208-TEST"]["address1"]), ("홍", "대전"))
check("토스 승인·스위트북 호출 없음", ([x for x in LOG if x[0] == "confirm"], sweetbook_calls()), ([], []))
check("알림톡 1건·텔레그램 1건", (len(ALIM), len(TG)), (1, 1))
check("텔레그램에 결제수단·처리자", all(x in TG[0] for x in ("계좌이체", "boss", "입금자 테바")), True)
check("두 번 처리하면 409", mp(shipping=SHIP)["status"], 409)
check("제작 요청 확인 창이 열린다", call("detail", adminTicket=ADMIN, orderRef="MD261208-TEST")["status"], 200)
made = fresh()
mp(shipping=SHIP, notify=False)
check("알림톡 끄면 텔레그램만", (len(ALIM), len(TG)), (0, 1))
made = fresh()
call("cancel", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("취소된 주문은 409", mp(shipping=SHIP)["status"], 409)
made = fresh()
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("카드 결제된 주문은 409", mp(shipping=SHIP)["status"], 409)
made = fresh(); WORLD["env"] = "sandbox"
DB["MD261208-TEST"]["vendor_env"] = "sandbox"
r = mp(shipping=SHIP)
check("Sandbox: 넘어가되 알림톡·텔레그램 없음", (r["status"], len(ALIM), len(TG)), (200, 0, 0))
WORLD["env"] = "live"

print("\n/shop 주문조회")
made = fresh()
lk = lambda **b: call("lookup", **b)
check("결제 전은 안 보임", lk(name="홍", phone="01011112222")["body"]["orders"], [])
call("place", t=made["token"], shipping=SHIP, **PAY)
r = lk(name="홍", phone="010 1111 2222")
check("이름+번호 맞으면 1건", len(r["body"]["orders"]), 1)
o = r["body"]["orders"][0]
check("주문번호·상태·금액", (o["order"]["order_id"], o["order"]["status"], o["order"]["total_amount"]),
      ("MD261208-TEST", "결제완료", amount))
check("품목: 일기책 1권", (o["items"][0]["product_name"], o["items"][0]["qty"]), ("마음일기 일기책 (가님) 1권", 1))
check("아이디·PDF 경로 없음", "a/1_inner.pdf" in str(o), False)
check("번호가 다르면 0건", lk(name="홍", phone="01099998888")["body"]["orders"], [])
check("이름이 다르면 0건", lk(name="김", phone="01011112222")["body"]["orders"], [])
check("번호가 짧으면 400", lk(name="홍", phone="0101")["status"], 400)
DB["MD261208-TEST"]["status"] = "SHIPPED"
check("스위트북 배송중 → 배송중", lk(name="홍", phone="01011112222")["body"]["orders"][0]["order"]["status"], "배송중")

print("\n테스트(Sandbox)")
DB.clear(); LOG.clear(); ALIM.clear(); TG.clear(); WORLD.update(env="sandbox", files=True, alim_fail=False)
made = call("create", adminTicket=ADMIN, people=PEOPLE)["body"]
check("결제 없이 결제완료", call("place", t=made["token"], shipping=SHIP)["status"], 200)
check("승인 없음", [x for x in LOG if x[0] == "confirm"], [])
check("Sandbox 는 알림톡·텔레그램 안 보냄", (ALIM, TG), ([], []))
WORLD["env"] = "live"
check("Sandbox 링크를 운영에서 열면 410", call("view", t=made["token"])["status"], 410)

print()
if FAILS:
    print(f"실패 {len(FAILS)}건: {FAILS}")
    sys.exit(1)
print("전부 통과")
