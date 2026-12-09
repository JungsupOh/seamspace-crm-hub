#!/usr/bin/env python3
"""
견적 기준일(until) — 견적을 낸 뒤 학생이 일기를 더 써도 그날까지 쓴 일기만 인쇄한다.

**지켜야 하는 것**
  · 기준일 당일에 쓴 일기는 들어가고, 다음 날 일기는 빠진다.
  · 기준일이 없으면 지금처럼 전부.
  · 형식이 틀리면 거부(조용히 무시하면 견적과 책이 달라진다).
  · 견적(stats)과 PDF(build_volume)가 같은 걸러내기를 쓴다.
  · 결제 링크에 기준일이 실려 고객 화면에 보이고, 행에서 다시 읽어도 남는다.
"""

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "api", "print"))
os.environ["PRINT_SESSION_SECRET"] = "test-secret-for-unit-test"

from _lib import bookbuild, diarystats, mdiary, paylink, session  # noqa: E402

FAILS = []


def check(label, got, want):
    if got == want:
        print(f"  ok   {label}  ({got!r})")
    else:
        print(f"  FAIL {label}  {got!r} (기대 {want!r})")
        FAILS.append(label)


ENTRIES = [
    {"id": 1, "date": "2026-11-30T03:00:00Z", "traffic": "GREEN", "username": "a", "name": "가"},
    {"id": 2, "date": "2026-12-08 21:59:00", "traffic": "YELLOW", "username": "a", "name": "가"},
    {"id": 3, "date": "2026-12-09T00:10:00Z", "traffic": "RED", "username": "a", "name": "가"},
    {"id": 4, "date": "깨진 날짜", "traffic": "GREEN"},
]

print("걸러내기")
ids = lambda xs: [e["id"] for e in xs]
check("기준일 없음 = 전부", ids(diarystats.apply_until(ENTRIES, None)), [1, 2, 3, 4])
check("빈 문자열 = 전부", ids(diarystats.apply_until(ENTRIES, "")), [1, 2, 3, 4])
check("당일 포함·다음 날 제외", ids(diarystats.apply_until(ENTRIES, "2026-12-08")), [1, 2, 4])
check("앞 달까지", ids(diarystats.apply_until(ENTRIES, "2026-11-30")), [1, 4])
for bad in ("2026/12/08", "20261208", "12-08", "2026-12-08; drop"):
    try:
        diarystats.apply_until(ENTRIES, bad)
        check(f"형식 거부 {bad!r}", "통과", "거부")
    except diarystats.BadUntil:
        check(f"형식 거부 {bad!r}", "거부", "거부")

print("\n견적(stats)")
mdiary.fetch_all = lambda token, username: list(ENTRIES)
s = diarystats.build("t", "a", until="2026-12-08")
check("기준일까지 편수", (s["renderable"], s["lastDate"], s["until"]), (2, "2026-12-08", "2026-12-08"))
check("월별 집계", s["monthly"], [{"ym": "2026-11", "count": 1}, {"ym": "2026-12", "count": 1}])
s = diarystats.build("t", "a")
check("기준일 없으면 전부", (s["renderable"], s["until"]), (3, None))

print("\nPDF(build_volume) 도 같은 걸러내기")
seen = {}


def fake_select(entries, ym_from, ym_to, include_secret):
    seen["ids"] = ids(entries)
    raise bookbuild.BuildError("여기서 멈춤")


bookbuild.select_entries = fake_select
try:
    bookbuild.build_volume("t", "a", "2026-11", "2026-12", until="2026-12-08")
except bookbuild.BuildError:
    pass
check("PDF 에 넘어간 글", seen.get("ids"), [1, 2, 4])

print("\n결제 링크에 기준일")
PEOPLE = [{"username": "a", "name": "가", "includeSecret": True, "until": "2026-12-08",
           "volumes": [{"volume": 1, "from": "2026-11", "to": "2026-12", "pages": 60, "blanks": 0,
                        "held": {"path": "a/1_inner.pdf", "coverPath": "a/1_cover.pdf", "pages": 60,
                                 "title": "가 책", "ref": "PRINT-a-1"}}]}]
people, product, shipping, amount, _ = paylink.build(PEOPLE)
link = session.read_paylink(session.make_paylink("MD1", "live", people, product, shipping, amount))
check("고객 화면에 기준일", paylink.public_view(link)["people"][0]["until"], "2026-12-08")
row = {"order_ref": "MD1", **{k: v for k, v in [("volumes", paylink.order_context(link)["volumes"])]},
       "product_amount": product, "shipping_fee": shipping, "total_amount": amount, "vendor_env": "live"}
check("행에 기준일", row["volumes"][0]["until"], "2026-12-08")
check("행에서 다시 읽어도", paylink.public_view(paylink.link_dict_from_row(row))["people"][0]["until"], "2026-12-08")
no_until = [{**PEOPLE[0], "until": ""}]
p2 = paylink.build(no_until)
link2 = session.read_paylink(session.make_paylink("MD2", "live", *p2[:4]))
check("기준일 없으면 None", paylink.public_view(link2)["people"][0]["until"], None)
try:
    paylink.build([{**PEOPLE[0], "until": "12월 8일"}])
    check("링크 기준일 형식 거부", "통과", "거부")
except paylink.LinkError:
    check("링크 기준일 형식 거부", "거부", "거부")

print()
if FAILS:
    print(f"실패 {len(FAILS)}건: {FAILS}")
    sys.exit(1)
print("전부 통과")
