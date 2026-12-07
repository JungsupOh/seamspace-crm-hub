#!/usr/bin/env python3
"""
뒤쪽 채움 면 검증.

**이 테스트가 생긴 이유.** 일기가 최소 분량(스위트북 50페이지)에 모자라면 뒤를 채워
만든다. 예전에는 종이색만 칠한 면이었는데, 수십 장이 이어지면 파본처럼 보여서
맨 앞 간지와 같은 디자인(오른쪽 아래 로켓)으로 바꿨다. 간지처럼 **종이 앞면(홀수
페이지)에만** 로켓을 넣고 뒷면은 비운다.

draw_rocket 을 세는 가짜로 바꿔 몇 페이지에 그려졌는지 본다. reportlab 이 필요하다:

    pip install -r requirements.txt
"""

import io
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "api", "print"))

from _lib import pricing, render  # noqa: E402

FAILS = []


def check(label, got, want):
    if got == want:
        print(f"  ok   {label}  ({got!r})")
    else:
        print(f"  FAIL {label}  {got!r} (기대 {want!r})")
        FAILS.append(label)


def diaries(n):
    return [{"id": i, "username": "u", "name": "김", "traffic": "GREEN", "topic": "주제",
             "content": "오늘", "date": f"2026-03-{(i % 28) + 1:02d}T09:00:00.000Z"}
            for i in range(n)]


def run(n, pad_to):
    """로켓이 그려진 페이지 번호(1부터)를 돌려준다."""
    hits = []
    page = {"n": 1}
    real_rocket = render.draw_rocket

    orig_show = render.canvas.Canvas.showPage

    def show(self):
        page["n"] += 1
        return orig_show(self)

    def rocket(c, *a, **k):
        hits.append(page["n"])
        return real_rocket(c, *a, **k)

    render.draw_rocket = rocket
    render.canvas.Canvas.showPage = show
    try:
        out = render.render_volume(diaries(n), io.BytesIO(), pad_to=pad_to,
                                   page=pricing.page_size("sweetbook"))
    finally:
        render.draw_rocket = real_rocket
        render.canvas.Canvas.showPage = orig_show
    return out, hits


print("일기 10편 → 50페이지로 채우기")
pad_to = pricing.printed_pages(10, "sweetbook")
check("견적이 매긴 페이지 수", pad_to, 50)
out, hits = run(10, pad_to)
check("PDF 페이지 수가 견적과 같다", out["pages"], 50)
check("채운 면 수 (50 - 간지 2 - 일기 10)", out["blanks"], 38)
# 간지(1페이지) + 채움 면 중 홀수 페이지(13, 15, … 49)
want = [1] + list(range(13, 50, 2))
check("로켓은 간지 앞면과 채움 면의 홀수 페이지에만", hits, want)
check("마지막 면(뒷면)은 비운다", 50 in hits, False)

print("\n일기 49편 → 짝수 맞추려고 한 면만 채움 (짝수 페이지라 로켓 없음)")
pad_to = pricing.printed_pages(49, "sweetbook")
out, hits = run(49, pad_to)
check("PDF 페이지 수", out["pages"], pad_to)
check("채운 면", out["blanks"], pad_to - 51)
check("채움 면에 로켓 없음 — 간지에만", hits, [1])

print("\n채울 필요가 없으면 간지에만 로켓")
out, hits = run(48, 0)
check("채운 면 없음", out["blanks"], 0)
check("로켓은 간지 하나", hits, [1])

print()
if FAILS:
    print(f"실패 {len(FAILS)}건: {FAILS}")
    sys.exit(1)
print("전부 통과")
