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
  · [링크 다시 복사] 는 같은 주문번호·같은 금액.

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

from _lib import bookbuild, ordering, paylink, session, storage, sweetbook  # noqa: E402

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
    ALIM.clear()

    class Res:
        def __init__(self, ok): self.ok, self.status_code, self.text = ok, 200 if ok else 500, ""

    def post(url, json=None, timeout=None):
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
    DB.clear(); LOG.clear(); ALIM.clear()
    WORLD.update(env="live", files=True, credit=True, publish_ok=True, alim_fail=False)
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

print("\n링크 다시 복사")
r = call("relink", adminTicket=ADMIN, orderRef="MD261208-TEST")
link = session.read_paylink(r["body"]["token"])
check("같은 주문번호", link["ref"], "MD261208-TEST")
check("같은 금액", link["amount"], amount)
check("같은 보관 PDF", paylink.held_volumes(link)[0]["path"], "a/1_inner.pdf")

print("\n고객 결제 → 결제완료(제작대기)")
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("성공", r["status"], 200)
check("결제완료(제작대기)", DB["MD261208-TEST"]["status"], "AWAITING_PRODUCTION")
check("배송지 기록", DB["MD261208-TEST"]["recipient_name"], "홍")
check("승인은 링크 주문번호·금액", [x for x in LOG if x[0] == "confirm"], [("confirm", "MD261208-TEST", amount)])
check("스위트북 호출 없음", sweetbook_calls(), [])
check("고객 화면: 결제됨", call("view", t=made["token"])["body"]["paid"], True)
check("결제완료 알림톡 1건", len(ALIM), 1)
check("알림톡: 템플릿·받는 분·연락처", (ALIM[0]["tpl_code"], ALIM[0]["name"], ALIM[0]["phone"]),
      ("UH_5411", "홍", "010-1111-2222"))
check("알림톡: 상품명", ALIM[0]["product_name"], "마음일기 일기책 (가님)")
r = call("place", t=made["token"], shipping=SHIP, **PAY)
check("두 번째 결제는 409", r["status"], 409)
check("두 번째 결제엔 알림톡 없음", len(ALIM), 1)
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
r = call("prepare", adminTicket=ADMIN, orderRef="MD261208-TEST")
check("제작 요청 성공", r["status"], 200)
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

print("\n테스트(Sandbox)")
DB.clear(); LOG.clear(); ALIM.clear(); WORLD.update(env="sandbox", files=True, alim_fail=False)
made = call("create", adminTicket=ADMIN, people=PEOPLE)["body"]
check("결제 없이 결제완료", call("place", t=made["token"], shipping=SHIP)["status"], 200)
check("승인 없음", [x for x in LOG if x[0] == "confirm"], [])
check("Sandbox 는 알림톡 안 보냄", ALIM, [])
WORLD["env"] = "live"
check("Sandbox 링크를 운영에서 열면 410", call("view", t=made["token"])["status"], 410)

print()
if FAILS:
    print(f"실패 {len(FAILS)}건: {FAILS}")
    sys.exit(1)
print("전부 통과")
