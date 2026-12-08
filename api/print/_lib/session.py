"""
고객용 서명 토큰.

**왜 필요한가.** 관리자용 엔드포인트(stats/generate)는 요청 본문의 username 으로
조회 대상을 정한다. mDiary 서버가 일반 계정의 교차 조회를 막아 주긴 하지만,
**슈퍼유저 토큰은 뚫려 있다**(개발팀 확인 2026-10). 공개 사이트에서 "토큰과 아이디를
본문으로 받는" 구조를 그대로 열면, 어쩌다 슈퍼유저 계정이 들어왔을 때 아무 학생의
일기나 뽑아볼 수 있다.

그래서 고객 흐름은 로그인 시점에 username 을 **서명해서 묶어** 두고, 이후 요청에서는
본문의 username 을 아예 보지 않는다. 클라이언트가 바꿀 수 없는 값만 쓴다.

형식:  base64url(json(payload)) + "." + base64url(hmac_sha256(key, 앞부분))

JWT 를 쓰지 않은 이유 — 라이브러리 없이 표준 라이브러리만으로 끝나고,
우리가 발급하고 우리가 읽는 용도라 알고리즘 협상(alg 혼동 공격)이 필요 없다.
alg 를 아예 두지 않으므로 그 사고 자체가 성립하지 않는다.
"""

import base64
import hashlib
import hmac
import json
import os
import time

# 고객 세션 수명. 짧으면 일기가 많은 사용자가 PDF 만드는 중에 끊기고,
# 길면 탈취됐을 때 오래 산다. 주문 한 건을 끝내기에 넉넉한 선으로 2시간.
SESSION_TTL = 2 * 60 * 60
# 책 주문 티켓. 책을 만든 직후 바로 결제하므로 더 짧아도 되지만,
# 배송지 입력·결제창에서 머무는 시간을 감안한다.
TICKET_TTL = 60 * 60


class SessionError(Exception):
    def __init__(self, message, status=401):
        super().__init__(message)
        self.status = status


def _key():
    secret = (os.environ.get("PRINT_SESSION_SECRET") or "").strip()
    if not secret:
        # 기본값을 만들어 주면 안 된다. 키가 없는데 조용히 동작하면
        # 서명이 아무 의미가 없어지고, 그 사실을 아무도 모른다.
        raise SessionError(
            "PRINT_SESSION_SECRET 환경변수가 없어 고객 로그인을 처리할 수 없습니다.",
            status=503,
        )
    return secret.encode()


def _b64e(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _b64d(text):
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + pad)


def _sign(body):
    return _b64e(hmac.new(_key(), body.encode(), hashlib.sha256).digest())


def _encode(payload, ttl):
    data = dict(payload)
    data["exp"] = int(time.time()) + ttl
    body = _b64e(json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode())
    return f"{body}.{_sign(body)}"


def _decode(token, kind):
    if not token or not isinstance(token, str) or "." not in token:
        raise SessionError("로그인이 필요합니다.")
    body, _, sig = token.rpartition(".")
    # compare_digest — 앞자리부터 틀린 서명이 더 빨리 거부되면 서명을 한 글자씩
    # 맞춰 볼 수 있다. 길이가 달라도 같은 시간이 걸리게 둔다.
    if not hmac.compare_digest(_sign(body), sig):
        raise SessionError("로그인 정보가 올바르지 않습니다. 다시 로그인해 주세요.")
    try:
        data = json.loads(_b64d(body))
    except (ValueError, TypeError):
        raise SessionError("로그인 정보를 읽지 못했습니다. 다시 로그인해 주세요.")
    if data.get("k") != kind:
        # 세션 토큰을 주문 티켓 자리에 넣는 식의 바꿔치기를 막는다
        raise SessionError("로그인 정보가 올바르지 않습니다. 다시 로그인해 주세요.")
    if int(data.get("exp") or 0) < time.time():
        raise SessionError("로그인이 만료되었습니다. 다시 로그인해 주세요.")
    return data


# ── 로그인 세션 ──────────────────────────────────────
def make_session(username, name, mdiary_token):
    return _encode({"k": "s", "u": username, "n": name or "", "t": mdiary_token}, SESSION_TTL)


def read_session(token):
    d = _decode(token, "s")
    username = (d.get("u") or "").strip()
    mdiary_token = d.get("t")
    if not username or not mdiary_token:
        raise SessionError("로그인 정보가 비어 있습니다. 다시 로그인해 주세요.")
    return {"username": username, "name": d.get("n") or "", "token": mdiary_token}


# ── 주문 티켓 ────────────────────────────────────────
def make_ticket(username, book_uids, amount, volumes):
    """
    만들어 둔 책을 주문할 수 있는 권한.

    bookUid 만으로 주문을 받으면, 남이 준비한 책 번호를 알아낸 사람이 그걸로
    주문을 넣을 수 있다. 금액도 함께 묶어 두어야 클라이언트가 결제액을 깎지 못한다.
    """
    return _encode(
        {"k": "b", "u": username, "b": list(book_uids), "a": int(amount), "v": volumes},
        TICKET_TTL,
    )


def read_ticket(token, username):
    d = _decode(token, "b")
    if (d.get("u") or "") != username:
        raise SessionError("다른 계정에서 만든 주문입니다. 처음부터 다시 진행해 주세요.", status=403)
    uids = [u for u in (d.get("b") or []) if u]
    if not uids:
        raise SessionError("주문할 책이 없습니다. PDF 를 먼저 만들어 주세요.", status=400)
    return {"bookUids": uids, "amount": int(d.get("a") or 0), "volumes": d.get("v") or []}


# ── 관리자 티켓 ──────────────────────────────────────
# 관리자 화면은 mDiary 토큰만 들고 있어서, 서버가 "이 요청을 관리자가 보냈는지" 를 알 수 없다.
# 대부분은 mDiary 가 막아 주지만 **결제 링크**는 우리 서버가 금액을 서명해 주는 일이라
# mDiary 에 맡길 수 없다. 로그인 때 허용목록을 통과한 아이디를 서명해 둔다.
ADMIN_TTL = 12 * 60 * 60


def make_admin(username):
    return _encode({"k": "a", "u": username}, ADMIN_TTL)


def read_admin(token):
    d = _decode(token, "a")
    username = (d.get("u") or "").strip()
    if not username:
        raise SessionError("관리자 로그인 정보가 비어 있습니다. 다시 로그인해 주세요.")
    return username


# ── 결제 링크 ────────────────────────────────────────
# 관리자가 만든 책을 고객이 배송지 입력·결제·주문까지 하게 보내는 링크.
# 책 번호·금액·주문번호를 서명해 묶는다 — 고객 쪽에서 금액을 깎거나 책을 바꿀 수 없다.
#
# **한 번만 쓰인다.** 주문번호(r)를 토스 orderId 로 그대로 쓰므로 같은 링크로 두 번
# 결제되지 않고(토스가 중복 orderId 를 거부), 스위트북 주문도 같은 값을 Idempotency-Key
# 로 넣는다. 주문이 들어가면 print_orders.order_ref 에 남아 링크 화면이 '완료' 로 바뀐다.
#
# 7일 — 고객이 배송지를 정하고 결제하기까지 며칠 걸릴 수 있다.
PAYLINK_TTL = 7 * 24 * 60 * 60


def make_paylink(ref, env, people, product, shipping, amount):
    """
    people: [{u, n, s, v: [{no, f, t, p, bl, pr, ip, cp, ti, rf}]}]
            u 아이디 · n 이름 · s 비밀글 포함 · no 권 · f/t 구간 · p 페이지 · bl 빈 면 · pr 가격
            ip/cp 보관된 내지·표지 PDF 경로 · ti 책 제목 · rf 스위트북 멱등 키
    **스위트북 책 번호가 아니라 보관된 PDF 를 묶는다.** 결제 전에는 스위트북에 아무것도
    보내지 않고, 결제가 되면 이 PDF 로 책을 만든다.
    """
    return _encode(
        {"k": "p", "r": ref, "e": env, "pp": people, "c": int(time.time()),
         "pa": int(product), "sh": int(shipping), "a": int(amount)},
        PAYLINK_TTL,
    )


def read_paylink(token):
    try:
        d = _decode(token, "p")
    except SessionError as e:
        # 고객이 보는 말로 바꾼다 — '로그인' 이야기는 이 화면에 맞지 않는다.
        if "만료" in str(e):
            raise SessionError("결제 링크가 만료되었습니다. 담당자에게 새 링크를 요청해 주세요.", status=410)
        raise SessionError("결제 링크가 올바르지 않습니다. 받은 링크를 다시 확인해 주세요.", status=400)
    people = d.get("pp") or []
    vols = [v for p in people for v in (p.get("v") or [])]
    if not d.get("r") or not vols or not all(v.get("ip") and v.get("cp") and v.get("rf") for v in vols):
        raise SessionError("결제 링크에 주문할 책이 없습니다.", status=400)
    return {
        "ref": d["r"], "env": d.get("e") or "sandbox", "people": people,
        "productAmount": int(d.get("pa") or 0), "shippingFee": int(d.get("sh") or 0),
        "amount": int(d.get("a") or 0), "exp": int(d.get("exp") or 0),
        # 책(PDF)을 만든 시각에 가깝다 — 담기 직후 링크를 만드니까. 그 뒤에 쓴 일기는
        # 책에 없다는 걸 고객 화면에 알린다.
        "createdAt": int(d.get("c") or 0),
    }


# ── 짧은 결제 링크 ───────────────────────────────────
# 긴 링크는 책 정보 전체를 서명해 담아 수백 자가 됐다. 이제 결제요청 행(print_orders)이
# 서버에 있으니 링크에는 주문번호와 짧은 서명만 넣는다 — 'MD261208-Y5M7.AbCdEf123456'.
# 금액·책은 행에서 읽으므로 고객이 바꿀 수 없고, 서명이 있어 주문번호만 알아서는 열 수 없다.
# 유효기간은 두지 않는다 — 결제요청 상태일 때만 결제되고, 직원이 [취소]로 막는다.
SHORT_SIG_LEN = 12


def _short_sig(ref):
    return _b64e(hmac.new(_key(), f"pl:{ref}".encode(), hashlib.sha256).digest())[:SHORT_SIG_LEN]


def make_short_paylink(ref):
    return f"{ref}.{_short_sig(ref)}"


def is_short_paylink(token):
    """긴 링크는 '본문.서명' 이고 본문이 base64 json 이라 길다. 짧은 링크는 주문번호로 시작한다."""
    return isinstance(token, str) and len(token) <= 60 and token.startswith("MD") and "." in token


def read_short_paylink(token):
    """짧은 링크 → 주문번호. 서명이 틀리면 SessionError(400)."""
    ref, _, sig = (token or "").strip().rpartition(".")
    if not ref or not sig or not hmac.compare_digest(_short_sig(ref), sig):
        raise SessionError("결제 링크가 올바르지 않습니다. 받은 링크를 다시 확인해 주세요.", status=400)
    return ref
