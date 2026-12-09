"""
결제 링크 — 관리자가 만든 책을 고객이 배송지 입력·결제·주문까지 하게 보낸다.

네트워크를 타지 않는 계산만 여기 둔다(시험할 수 있게). 엔드포인트는 api/print/paylink.py.

**가격은 서버가 다시 매긴다.** 화면이 보낸 금액을 받지 않고, 권마다 페이지 수로
pricing.price_for 를 다시 부른다. 견적과 같은 함수라 화면 금액과 어긋나지 않고,
화면 값이 틀려도(옛 바구니·조작) 링크에는 올바른 금액이 서명된다.
"""

import re

from . import pricing

VENDOR = "sweetbook"
MAX_PEOPLE = 20


class LinkError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _int(value, label):
    try:
        n = int(value)
    except (TypeError, ValueError):
        raise LinkError(f"{label} 값이 올바르지 않습니다.")
    return n


def build(people_in):
    """
    화면이 보낸 묶음을 검증하고 링크에 서명할 값으로 줄인다.

    people_in: [{username, name, includeSecret,
                 volumes: [{volume, from, to, pages, blanks, held: {path, coverPath, pages, title, ref}}]}]
    반환: (people, product, shipping, amount, volume_count)

    held 는 generate(hold=True)가 돌려준 보관 PDF 정보다. 스위트북에는 아직 아무것도 없다.
    """
    if not isinstance(people_in, list) or not people_in:
        raise LinkError("결제 링크에 담을 책이 없습니다.")
    if len(people_in) > MAX_PEOPLE:
        raise LinkError(f"한 링크에는 {MAX_PEOPLE}명까지 담을 수 있습니다.")

    people = []
    seen = set()
    users = set()
    product = 0
    for person in people_in:
        username = str((person or {}).get("username") or "").strip()
        if not username:
            raise LinkError("아이디가 빠진 항목이 있습니다.")
        if username in users:
            raise LinkError(f"{username} 이(가) 두 번 담겼습니다.")
        users.add(username)
        vols_in = person.get("volumes") or []
        if not vols_in:
            raise LinkError(f"{username} 의 책이 없습니다.")
        vols = []
        for idx, v in enumerate(vols_in):
            held = (v or {}).get("held") or {}
            path = str(held.get("path") or "").strip()
            cover_path = str(held.get("coverPath") or "").strip()
            ref = str(held.get("ref") or "").strip()
            if not (path and cover_path and ref):
                raise LinkError(f"{username} 의 책 중 PDF 가 보관되지 않은 권이 있습니다. PDF 를 다시 만들어 주세요.")
            # 보관 경로는 generate 가 '{아이디}/...' 로 만든다. 다른 사람 파일을 끼워 넣지 못하게 맞춰 본다.
            if not (path.startswith(f"{username}/") and cover_path.startswith(f"{username}/")):
                raise LinkError(f"{username} 의 PDF 경로가 올바르지 않습니다.")
            if path in seen:
                raise LinkError("같은 책이 두 번 담겼습니다.")
            seen.add(path)
            pages = _int(v.get("pages"), "페이지")
            if _int(held.get("pages") or pages, "페이지") != pages:
                raise LinkError(f"{username} {idx + 1}권의 페이지 수가 보관된 PDF 와 다릅니다.")
            # 분권의 2권째부터는 기본료가 낮다 — 견적(pricing._build)과 같은 규칙
            price = pricing.price_for(pages, VENDOR, first=(idx == 0))
            if price is None:
                raise LinkError(f"{username} {idx + 1}권이 {pages}페이지라 제작할 수 없습니다.")
            product += price
            vols.append({
                "no": _int(v.get("volume") or idx + 1, "권 번호"),
                "f": str(v.get("from") or ""), "t": str(v.get("to") or ""),
                "p": pages, "bl": max(0, _int(v.get("blanks") or 0, "빈 면")),
                "pr": price, "ip": path, "cp": cover_path, "rf": ref[:100],
                "ti": str(held.get("title") or username)[:120],
            })
        until = str(person.get("until") or "").strip()
        if until and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", until):
            raise LinkError(f"{username} 의 견적 기준일 형식이 올바르지 않습니다.")
        people.append({
            "u": username,
            "un": until,   # 견적 기준일 — 고객 화면에 '이날까지 쓴 일기' 로 보인다
            "n": str(person.get("name") or username).strip()[:40],
            "s": person.get("includeSecret", True) is not False,
            "v": vols,
        })

    shipping = pricing.shipping_fee(VENDOR)
    return people, product, shipping, product + shipping, len(seen)


def held_volumes(link):
    """결제 후 스위트북에 올릴 순서대로 보관 PDF 정보를 꺼낸다(bookbuild.publish_held 입력)."""
    spec = pricing.VENDORS[VENDOR]["spec"]
    return [
        {"path": v["ip"], "coverPath": v["cp"], "pages": v["p"], "spec": spec,
         "title": v.get("ti") or p.get("n") or "", "ref": v["rf"]}
        for p in link["people"] for v in (p.get("v") or [])
    ]


def public_view(link):
    """
    고객 화면에 보낼 값. 아이디·책 번호·원가는 넣지 않는다 — 고객이 볼 값이 아니고,
    링크가 다른 사람에게 넘어가도 일기 계정이 드러나지 않게.
    """
    return {
        "orderRef": link["ref"],
        "people": [
            {
                "name": p.get("n") or "",
                "includeSecret": bool(p.get("s", True)),
                "until": p.get("un") or None,
                "volumes": [
                    {"volume": v.get("no"), "from": v.get("f"), "to": v.get("t"),
                     "pages": v.get("p"), "blanks": v.get("bl", 0), "price": v.get("pr")}
                    for v in (p.get("v") or [])
                ],
            }
            for p in link["people"]
        ],
        "productAmount": link["productAmount"],
        "shippingFee": link["shippingFee"],
        "totalAmount": link["amount"],
        "expiresAt": link["exp"],
        "createdAt": link.get("createdAt") or 0,
    }


def order_context(link, book_uids=()):
    """
    print_orders 에 남길 맥락(결제요청 때 만든다).

    권마다 누구 책인지와 **보관 PDF 정보 전체**를 남긴다 — 직원이 [제작 요청]을 누르면 이 행만 보고
    스위트북에 책을 만들고(held_from_row), [링크 다시 복사]도 이 행으로 링크를 다시 서명한다
    (link_from_row). payLink 표시는 결제 링크 주문만 골라 읽는 데 쓴다.
    """
    people = link["people"]
    flat = [(p, v) for p in people for v in (p.get("v") or [])]
    uids = list(book_uids)
    return {
        "username": ",".join(p.get("u", "") for p in people),
        "name": "·".join(p.get("n", "") for p in people),
        "vendor": VENDOR,
        "includeSecret": all(p.get("s", True) for p in people),
        "volumes": [
            {"volume": v.get("no"), "from": v.get("f"), "to": v.get("t"), "pages": v.get("p"),
             "blanks": v.get("bl", 0), "price": v.get("pr"),
             "username": p.get("u"), "name": p.get("n"), "includeSecret": p.get("s", True),
             "until": p.get("un") or None,
             "bookUid": uids[i] if i < len(uids) else None,
             "pdfPath": v.get("ip"), "coverPath": v.get("cp"), "title": v.get("ti"), "ref": v.get("rf"),
             "payLink": True}
            for i, (p, v) in enumerate(flat)
        ],
        "bookUids": uids,
        "productAmount": link["productAmount"],
        "shippingFee": link["shippingFee"],
        "totalAmount": link["amount"],
    }


def held_from_row(row):
    """print_orders 행 → 스위트북에 올릴 보관 PDF 목록(bookbuild.publish_held 입력). 권 순서 유지."""
    spec = pricing.VENDORS[VENDOR]["spec"]
    out = []
    for v in row.get("volumes") or []:
        if not (v.get("pdfPath") and v.get("coverPath") and v.get("ref")):
            raise LinkError(f"{v.get('name') or ''} {v.get('volume')}권의 보관 PDF 정보가 없습니다.", 409)
        out.append({"path": v["pdfPath"], "coverPath": v["coverPath"], "pages": int(v.get("pages") or 0),
                    "spec": spec, "title": v.get("title") or v.get("name") or "", "ref": v["ref"]})
    if not out:
        raise LinkError("주문에 책이 없습니다.", 409)
    return out


def link_from_row(row):
    """
    print_orders 행 → session.make_paylink 인자(people, product, shipping, amount).
    금액은 행에 적힌 값(링크를 처음 만들 때 서버가 매긴 값) 그대로 — 다시 서명해도 금액이 바뀌지 않는다.
    """
    people, index = [], {}
    for v in row.get("volumes") or []:
        u = v.get("username") or ""
        if u not in index:
            index[u] = {"u": u, "n": v.get("name") or u, "s": v.get("includeSecret", True) is not False,
                        "un": v.get("until") or "", "v": []}
            people.append(index[u])
        index[u]["v"].append({
            "no": v.get("volume"), "f": v.get("from"), "t": v.get("to"), "p": v.get("pages"),
            "bl": v.get("blanks", 0), "pr": v.get("price"),
            "ip": v.get("pdfPath"), "cp": v.get("coverPath"), "ti": v.get("title"), "rf": v.get("ref"),
        })
    return people, int(row.get("product_amount") or 0), int(row.get("shipping_fee") or 0), int(row.get("total_amount") or 0)


def _epoch(iso):
    from datetime import datetime
    try:
        return int(datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp())
    except (TypeError, ValueError):
        return 0


def link_dict_from_row(row):
    """
    짧은 링크용 — print_orders 행을 session.read_paylink 와 같은 모양으로.
    exp 0 = 기한 없음(결제요청 상태일 때만 결제되고, 직원이 취소로 막는다).
    """
    people, product, shipping, amount = link_from_row(row)
    if not people or not all(v.get("ip") and v.get("cp") and v.get("rf") for p in people for v in p["v"]):
        raise LinkError("결제 링크에 주문할 책이 없습니다.", 400)
    return {
        "ref": row["order_ref"], "env": row.get("vendor_env") or "sandbox", "people": people,
        "productAmount": product, "shippingFee": shipping, "amount": amount,
        "exp": 0, "createdAt": _epoch(row.get("created_at")),
    }


# ── /shop 주문조회 ─────────────────────────────────────
# 결제 전(결제요청)·결제 전 취소는 고객 주문이 아니다.
_LOOKUP_LABEL = {
    "AWAITING_PRODUCTION": "결제완료", "BOOKS_READY": "결제완료", "ORDERED": "결제완료",
    "PAID": "제작중", "CONFIRMED": "제작중", "IN_PRODUCTION": "제작중",
    "PRODUCTION_COMPLETE": "배송준비", "SHIPPED": "배송중", "DELIVERED": "배송완료",
    "CANCELLED": "취소",
}


def digits(s):
    return "".join(ch for ch in str(s or "") if ch.isdigit())


def lookup_entry(row):
    """print_orders 행 → /shop/lookup 화면의 {order, items} 한 건. 고객이 볼 값만."""
    status = row.get("status") or ""
    if status == "PAYMENT_REQUESTED" or (status == "CANCELLED" and not row.get("vendor_order_uid")):
        return None
    ref = row.get("order_ref") or ""
    items = []
    for i, v in enumerate(row.get("volumes") or []):
        who = v.get("name") or ""
        price = int(v.get("price") or 0)
        items.append({
            "id": i + 1, "order_id": ref, "product_id": "diary-book",
            "product_name": f"마음일기 일기책{f' ({who}님)' if who else ''} {v.get('volume') or i + 1}권",
            "option": f"{v.get('pages')}쪽" if v.get("pages") else None,
            "qty": 1, "unit_price": price, "subtotal": price,
        })
    return {
        "order": {
            "id": 0, "order_id": ref, "created_at": row.get("ordered_at") or row.get("created_at") or "",
            "status": _LOOKUP_LABEL.get(status, "결제완료"),
            "zipcode": row.get("postal_code") or "", "address": row.get("address1") or "",
            "address_detail": row.get("address2") or "", "delivery_memo": row.get("shipping_memo") or "",
            "subtotal": int(row.get("product_amount") or 0), "shipping_fee": int(row.get("shipping_fee") or 0),
            "discount": 0, "total_amount": int(row.get("total_amount") or 0),
            "carrier": row.get("tracking_carrier") or None, "tracking_number": row.get("tracking_number") or None,
            "shipped_at": row.get("shipped_at") or None, "delivered_at": row.get("delivered_at") or None,
        },
        "items": items,
    }
