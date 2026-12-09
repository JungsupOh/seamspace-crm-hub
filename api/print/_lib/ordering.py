"""
주문 공통 — 관리자용(order.py)과 고객용(customer/order.py)이 공유한다.

토스 승인, 주문번호 발급, print_orders 저장, 배송지 검증.
**결제 승인 → 스위트북 주문 순서**는 두 경로 모두에서 지켜야 한다
(인쇄된 책은 되돌릴 수 없고, 결제는 환불로 되돌릴 수 있다).
"""

import html
import json
import sys
import os
import random
import string
from datetime import datetime, timedelta, timezone

import requests


def supabase():
    url = os.environ.get("SUPABASE_URL") or os.environ.get("VITE_SUPABASE_URL")
    key = (
        os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
        or os.environ.get("VITE_SUPABASE_SERVICE_ROLE_KEY")
    )
    if not url or not key:
        raise RuntimeError("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 환경변수가 필요합니다.")
    return url.rstrip("/"), key


def toss_confirm(payment_key, order_id, amount):
    """confirm-toss Edge Function 으로 승인한다. 서비스롤 키로 호출한다."""
    base, key = supabase()
    res = requests.post(
        f"{base}/functions/v1/confirm-toss",
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        data=json.dumps({"paymentKey": payment_key, "orderId": order_id, "amount": amount}),
        timeout=40,
    )
    try:
        data = res.json()
    except ValueError:
        raise RuntimeError(f"결제 승인 응답을 읽지 못했습니다 (HTTP {res.status_code})")
    if not res.ok or not data.get("ok"):
        raise RuntimeError(data.get("error") or f"결제 승인 실패 (HTTP {res.status_code})")
    return data


KST = timezone(timedelta(hours=9))


def new_order_ref():
    """우리 주문번호. 고객에게 읽히는 값이라 타임스탬프 대신 날짜+난수로 만든다."""
    day = datetime.now(KST).strftime("%y%m%d")
    tail = "".join(random.choices(string.ascii_uppercase + string.digits, k=4))
    return f"MD{day}-{tail}"


def _as_int(value, default=None):
    """
    금액을 정수로. **스위트북은 금액을 소수로 준다**(23027.0).
    print_orders 의 금액 칸은 integer 라 그대로 넣으면 PostgREST 가
    'invalid input syntax for type integer' (22P02) 로 거부한다 —
    주문은 들어갔는데 기록만 빠져 알림톡을 못 보내는 상태가 된다.
    """
    if value is None or value == "":
        return default
    try:
        return int(round(float(value)))
    except (TypeError, ValueError):
        return default


# ── 결제 링크 주문의 단계 (print_orders.status) ───────────────────────
# 스위트북 주문 상태값(PAID·CONFIRMED·SHIPPED …)과 겹치지 않는 이름을 쓴다 — 웹훅이 같은
# 칸을 스위트북 값으로 덮어쓰므로, 겹치면 단계 구분이 무너진다.
#
#   PAYMENT_REQUESTED    결제요청 — 링크를 만들었고 고객 결제 전. 수령인은 빈 값
#   AWAITING_PRODUCTION  결제완료(제작대기) — 고객 결제 끝. 스위트북에는 아직 아무것도 없다
#   BOOKS_READY          결제완료(제작대기) — 직원이 [제작 요청]으로 스위트북에 책을 올렸다. 주문 전
#   CANCELLED            결제요청 단계에서 직원이 취소
#   (그 뒤)              [주문 넣기] 후 스위트북 상태 — 제작요청완료. vendor_order_uid 가 있다
REQUESTED = "PAYMENT_REQUESTED"
AWAITING = "AWAITING_PRODUCTION"
BOOKS_READY = "BOOKS_READY"
CANCELLED = "CANCELLED"
WAITING_STATUSES = (AWAITING, BOOKS_READY)
LOCAL_STATUSES = (REQUESTED, AWAITING, BOOKS_READY, CANCELLED)


def save_order(order_ref, order, shipping, ctx, live, status=None):
    """
    주문 내역을 print_orders 에 남긴다. 실패하면 RuntimeError — 호출부가 정한다
    (결제요청은 실패하면 링크를 주지 않고, 주문 뒤 기록 실패는 호출부가 삼킨다).
    """
    base, key = supabase()
    volumes = ctx.get("volumes") or []
    row = {
        "order_ref": order_ref,
        "vendor": ctx.get("vendor") or "sweetbook",
        "vendor_env": "live" if live else "sandbox",
        "vendor_order_uid": (order or {}).get("orderUid"),
        "diary_username": ctx.get("username") or "",
        "diary_name": ctx.get("name"),
        "recipient_name": shipping.get("recipientName", ""),
        "recipient_phone": shipping.get("recipientPhone", ""),
        "postal_code": shipping.get("postalCode"),
        "address1": shipping.get("address1"),
        "address2": shipping.get("address2") or None,
        "shipping_memo": shipping.get("memo") or None,
        "volumes": volumes,
        "include_secret": bool(ctx.get("includeSecret", True)),
        "book_uids": ctx.get("bookUids") or [],
        "product_amount": _as_int(ctx.get("productAmount"), 0),
        "shipping_fee": _as_int(ctx.get("shippingFee"), 0),
        "total_amount": _as_int(ctx.get("totalAmount"), 0),
        "vendor_cost": _as_int((order or {}).get("totalAmount")),
        "status": status or (order or {}).get("orderStatus") or "ORDERED",
        # 결제요청 단계는 아직 결제 전 — 결제 시각은 mark_paid 가 넣는다.
        "ordered_at": None if status == REQUESTED else datetime.now(timezone.utc).isoformat(),
    }
    res = requests.post(
        f"{base}/rest/v1/print_orders",
        headers={
            "Authorization": f"Bearer {key}",
            "apikey": key,
            "Content-Type": "application/json",
            "Prefer": "return=minimal",
        },
        data=json.dumps(row),
        timeout=20,
    )
    if not res.ok:
        raise RuntimeError(f"HTTP {res.status_code}: {res.text[:300]}")


def require_shipping(shipping):
    missing = [
        label
        for key, label in (
            ("recipientName", "받는 분"),
            ("recipientPhone", "연락처"),
            ("postalCode", "우편번호"),
            ("address1", "주소"),
        )
        if not (shipping.get(key) or "").strip()
    ]
    return missing


def find_order(order_ref):
    """
    print_orders 에서 주문번호로 한 행을 통째로 읽는다. 없으면 None.

    조회가 실패하면 예외를 올린다 — 호출부가 '모름' 을 '없음' 으로 착각하지 않게.
    """
    base, key = supabase()
    res = requests.get(
        f"{base}/rest/v1/print_orders",
        params={"order_ref": f"eq.{order_ref}", "select": "*", "limit": "1"},
        headers=_rest_headers(key),
        timeout=20,
    )
    if not res.ok:
        raise RuntimeError(f"HTTP {res.status_code}: {res.text[:200]}")
    rows = res.json()
    return rows[0] if rows else None


def _rest_headers(key, extra=None):
    h = {"Authorization": f"Bearer {key}", "apikey": key}
    h.update(extra or {})
    return h


def _patch(order_ref, fields, only_status=None):
    """
    한 행을 고친다. only_status 를 주면 그 상태일 때만 고친다 — 두 직원이 같은 버튼을 눌러도
    단계가 뒤로 가지 않게. 고친 행 수를 돌려준다.
    """
    base, key = supabase()
    params = {"order_ref": f"eq.{order_ref}"}
    if only_status:
        params["status"] = f"in.({','.join(only_status)})"
    res = requests.patch(
        f"{base}/rest/v1/print_orders",
        params=params,
        headers=_rest_headers(key, {"Content-Type": "application/json", "Prefer": "return=representation"}),
        data=json.dumps({**fields, "updated_at": datetime.now(timezone.utc).isoformat()}),
        timeout=20,
    )
    if not res.ok:
        raise RuntimeError(f"HTTP {res.status_code}: {res.text[:200]}")
    return len(res.json() or [])


def create_request(order_ref, ctx, live):
    """결제요청 — 링크를 만들 때 행을 만든다. 수령인은 결제 때 채운다."""
    save_order(order_ref, None, {}, ctx, live, status=REQUESTED)


def mark_paid(order_ref, shipping, paid_at=None):
    """고객 결제 완료 — 배송지·결제 시각을 넣고 제작대기로. 결제요청 상태일 때만."""
    return _patch(order_ref, {
        "recipient_name": (shipping.get("recipientName") or "").strip(),
        "recipient_phone": (shipping.get("recipientPhone") or "").strip(),
        "postal_code": shipping.get("postalCode"),
        "address1": shipping.get("address1"),
        "address2": shipping.get("address2") or None,
        "shipping_memo": shipping.get("memo") or None,
        "status": AWAITING,
        "ordered_at": paid_at or datetime.now(timezone.utc).isoformat(),
    }, only_status=(REQUESTED,))


def mark_books_ready(order_ref, book_uids):
    """[제작 요청] 끝 — 스위트북에 책을 올렸다."""
    return _patch(order_ref, {"book_uids": list(book_uids), "status": BOOKS_READY},
                  only_status=WAITING_STATUSES)


def mark_cancelled(order_ref):
    """결제요청 취소 — 결제 전에만."""
    return _patch(order_ref, {"status": CANCELLED, "cancelled_at": datetime.now(timezone.utc).isoformat()},
                  only_status=(REQUESTED,))


def mark_ordered(order_ref, order):
    """[주문 넣기] 끝 — 웹훅이 vendor_order_uid 로 이 행을 찾아 알림톡을 보낸다."""
    return _patch(order_ref, {
        "vendor_order_uid": (order or {}).get("orderUid"),
        "vendor_cost": _as_int((order or {}).get("totalAmount")),
        "status": (order or {}).get("orderStatus") or "ORDERED",
    })


def list_paylink_orders(env, limit=50):
    """
    결제 링크 주문을 세 단계로 나눠 돌려준다.

    결제 링크로 만든 행만 — volumes 의 payLink 표시로 고른다(관리자 직접 주문·학생 주문 제외).
    제작요청완료는 최근 limit 건.
    """
    base, key = supabase()
    res = requests.get(
        f"{base}/rest/v1/print_orders",
        params={
            "vendor_env": f"eq.{env}",
            "volumes": 'cs.[{"payLink":true}]',
            "select": "*",
            "order": "created_at.desc",
            "limit": "300",
        },
        headers=_rest_headers(key),
        timeout=20,
    )
    if not res.ok:
        raise RuntimeError(f"HTTP {res.status_code}: {res.text[:200]}")
    rows = res.json() or []
    requested = [r for r in rows if r.get("status") == REQUESTED]
    waiting = [r for r in rows if r.get("status") in WAITING_STATUSES and not r.get("vendor_order_uid")]
    waiting.sort(key=lambda r: r.get("ordered_at") or r.get("created_at") or "")   # 먼저 결제한 순
    done = [r for r in rows if r.get("vendor_order_uid")][:limit]
    return {"requested": requested, "waiting": waiting, "done": done}


# ── 결제완료 알림톡 ─────────────────────────────────────
# /shop 결제완료와 같은 승인 템플릿(UH_5411 상품결제완료 — 변수 name, product_name)을 쓴다.
# 제작접수(UM_4108)는 직원이 [주문 넣기]를 하면 스위트북 웹훅이 따로 보낸다.
ALIMTOK_SEND_URL = "http://tebahsoft.iptime.org:8310/main/alimtok_send/"
PAID_TEMPLATE = "UH_5411"


def book_product_name(names, books):
    """알림톡 상품명 — 웹훅(sweetbook-webhook productName)과 같은 꼴."""
    who = "·".join(n for n in names if n)
    vols = f" 전{books}권" if books > 1 else ""
    return f"마음일기 일기책{f' ({who}님)' if who else ''}{vols}"


def send_paid_alimtalk(name, phone, product_name):
    """
    결제완료 알림톡. **실패해도 예외를 올리지 않는다** — 결제·기록은 이미 끝났고,
    알림 실패로 고객 결제를 실패로 만들면 안 된다. 성공 여부만 돌려준다.
    """
    body = {"tpl_code": PAID_TEMPLATE, "name": (name or "").strip(),
            "phone": (phone or "").strip(), "product_name": product_name}
    if not body["name"] or not body["phone"]:
        return False
    try:
        res = requests.post(ALIMTOK_SEND_URL, json=body, timeout=8)
        print(f"[alimtalk] {PAID_TEMPLATE} 응답 {res.status_code}: {res.text[:200]}", file=sys.stderr)
        return res.ok
    except Exception as e:  # noqa: BLE001
        print(f"[alimtalk] {PAID_TEMPLATE} 예외: {e}", file=sys.stderr)
        return False


# ── 결제완료 텔레그램 (직원 알림) ─────────────────────────
def notify_paid_telegram(order_ref, shipping, product_name, amount, via=None):
    """
    고객 결제 직후 직원에게. notify-telegram 엣지 함수를 서비스롤 키로 부른다(봇 토큰은 그 함수에만).
    **실패해도 예외를 올리지 않는다** — 결제는 이미 끝났다.
    """
    addr = " ".join(x for x in (shipping.get("address1"), shipping.get("address2")) if x)
    text = (
        "📚 <b>일기책 결제 완료</b>" + (f" ({html.escape(via)})" if via else "") + "\n\n"
        f"🆔 {order_ref}\n"
        f"👤 {shipping.get('recipientName') or ''} / {shipping.get('recipientPhone') or ''}\n"
        f"🎁 {product_name}\n"
        f"💰 {int(amount or 0):,}원\n"
        + (f"📦 [{shipping.get('postalCode') or ''}] {addr}\n" if addr else "")
        + "\n👉 /print 결제완료(제작대기)에서 [제작 요청]"
    )
    try:
        base, key = supabase()
        res = requests.post(
            f"{base}/functions/v1/notify-telegram",
            headers={"Authorization": f"Bearer {key}", "apikey": key, "Content-Type": "application/json"},
            data=json.dumps({"text": text}), timeout=8,
        )
        print(f"[telegram] 결제완료 {order_ref} 응답 {res.status_code}: {res.text[:120]}", file=sys.stderr)
        return res.ok
    except Exception as e:  # noqa: BLE001
        print(f"[telegram] 결제완료 {order_ref} 예외: {e}", file=sys.stderr)
        return False


# ── /shop 주문조회 ───────────────────────────────────────
def lookup_orders(env, name, phone_digits, days=30, limit=20):
    """
    받는 분 이름이 같고 연락처 숫자가 같은 최근 주문(print_orders 원본 행).

    이름·번호는 DB 에서 eq 로 거르지 않는다 — 고객이 입력한 그대로 저장돼 앞뒤 공백·띄어쓰기·
    하이픈 유무가 제각각이다(첫 실주문이 eq 로 안 잡혔다). 최근 행을 받아 정규화해 비교한다.
    """
    base, key = supabase()
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    res = requests.get(
        f"{base}/rest/v1/print_orders",
        params={"vendor_env": f"eq.{env}", "created_at": f"gte.{since}",
                "select": "*", "order": "created_at.desc", "limit": "1000"},
        headers=_rest_headers(key), timeout=20,
    )
    if not res.ok:
        raise RuntimeError(f"HTTP {res.status_code}: {res.text[:200]}")
    rows = res.json() or []
    want = _norm_name(name)
    out = [r for r in rows
           if _norm_name(r.get("recipient_name")) == want
           and "".join(ch for ch in str(r.get("recipient_phone") or "") if ch.isdigit()) == phone_digits]
    print(f"[paylink] 주문조회 최근 {len(rows)}행 중 {len(out)}건 일치", file=sys.stderr)
    return out[:limit]


def _norm_name(s):
    return "".join(str(s or "").split())
