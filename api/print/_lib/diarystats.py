"""
일기 집계 — 관리자용(/api/print/stats)과 고객용(/api/print/customer/stats)이 공유한다.

원래 stats.py 의 do_POST 안에 다 들어 있었는데, 고객용에서 그대로 써야 해서 꺼냈다.
**조회 대상 username 을 누가 정하느냐만 다르고** 집계 로직은 같다.
"""

import re
from collections import Counter

from . import mdiary, pricing, secret
from .render import is_renderable, parse_api_date


class NotFound(Exception):
    pass


class BadUntil(ValueError):
    pass


def parse_until(value):
    """
    견적 기준일 'YYYY-MM-DD' → 그대로(검증만). 비었으면 None(기준일 없음 = 지금까지 전부).

    **왜 있나.** 견적을 낸 뒤에도 학생이 일기를 계속 쓴다. 며칠 뒤 PDF 를 만들면 편수가 늘어
    견적과 책·금액이 달라진다. 기준일을 정해 두면 견적도 PDF 도 그날까지 쓴 일기만 센다.
    """
    s = str(value or "").strip()
    if not s:
        return None
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
        raise BadUntil("견적 기준일은 YYYY-MM-DD 형식이어야 합니다.")
    return s


def apply_until(entries, until):
    """
    기준일(그날 포함)까지 쓴 일기만. 날짜는 월 구간과 같은 parse_api_date 기준으로 비교한다 —
    월별 집계·인쇄 구간과 어긋나지 않게. 날짜를 읽을 수 없는 글은 그대로 둔다(인쇄 가능 판정이 거른다).
    """
    until = parse_until(until)
    if not until:
        return entries
    out = []
    for e in entries:
        try:
            day = parse_api_date(e.get("date")).strftime("%Y-%m-%d")
        except (TypeError, ValueError, AttributeError):
            out.append(e)
            continue
        if day <= until:
            out.append(e)
    return out


def monthly_counts(entries):
    counter = Counter(parse_api_date(e["date"]).strftime("%Y-%m") for e in entries)
    return [{"ym": ym, "count": counter[ym]} for ym in sorted(counter)]


def build(token, username, mode=None, vendor=None, with_diagnostics=True,
          allow_padding=False, allow_empty=False, display_name=None, until=None):
    """
    일기를 전부 받아 월별 집계와 견적을 낸다.

    with_diagnostics=False 면 진단용 필드(skipped 목록, observedFields)를 빼고 준다.
    고객 화면에 보여줄 값이 아니고, 어떤 글이 왜 빠졌는지는 내부 정보다.

    allow_empty=True 면 일기가 0편이어도 0으로 채운 집계를 돌려준다.
    **본인 계정으로 들어온 고객용이 그렇다** — 0편인 것도 '내 글 확인'에서
    보여줘야 할 결과지, 로그인 단계에서 막을 일이 아니다.
    관리자용은 False 로 둔다. 거기서 0편은 보통 아이디를 잘못 친 것이다.
    """
    until = parse_until(until)
    entries = apply_until(mdiary.fetch_all(token, username), until)
    if not entries and not allow_empty:
        raise NotFound(f"'{username}' 사용자의 일기를 찾지 못했습니다. 아이디를 확인해 주세요.")

    renderable = [e for e in entries if is_renderable(e)]
    skipped = [
        {"id": e.get("id"), "date": e.get("date"), "traffic": e.get("traffic")}
        for e in entries
        if not is_renderable(e)
    ]

    # 비밀글 — 판별 가능할 때만 제외 집계를 만든다.
    secret_count, unknown_count = secret.count_secret(renderable)
    detectable = secret.detectable()
    public = [e for e in renderable if not secret.should_hide(e)] if detectable else []

    dates = sorted(parse_api_date(e["date"]) for e in renderable)
    monthly = monthly_counts(renderable)

    out = {
        "username": username,
        # 견적 기준일 — 이날까지 쓴 일기만 셌다. PDF 를 만들 때 같은 값을 넘겨야 견적과 같아진다.
        "until": until,
        # 표지에 들어갈 실제 이름. diary 응답에 username 과 함께 들어 있다.
        # 일기가 없으면 응답도 없으니 로그인 때 받은 이름으로 메운다.
        "name": mdiary.display_name(entries, display_name or username),
        "total": len(entries),
        "renderable": len(renderable),
        "skippedCount": len(skipped),
        "firstDate": dates[0].strftime("%Y-%m-%d") if dates else None,
        "lastDate": dates[-1].strftime("%Y-%m-%d") if dates else None,
        "monthly": monthly,
        "monthlyPublic": monthly_counts(public) if detectable else None,
        "secret": {
            # 판별 가능한지. False 면 화면이 '비밀글 제외' 선택지를 막아야 한다.
            "detectable": detectable,
            "count": secret_count,
            "unknown": unknown_count,
        },
        "vendors": pricing.vendor_list(),
        "quote": pricing.plan_volumes(
            monthly, mode or pricing.DEFAULT_MODE, vendor or pricing.DEFAULT_VENDOR,
            allow_padding,
        ),
    }
    if with_diagnostics:
        out["skipped"] = skipped[:50]
        out["secret"]["field"] = secret.field_name()
        # 필드명을 알아내기 위한 진단. 값은 싣지 않는다(일기 본문 유출 방지).
        out["secret"]["observedFields"] = secret.observed_fields(entries)
    return out
