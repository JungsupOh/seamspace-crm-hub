"""
일기 본문·주제·토닥토닥에 한글 폰트가 못 받는 글자(한자, 아랍 문자 등)가 있을 때
전체 언어를 받는 폰트로 바꿔 찍는다.

왜 폴백인가
──────────
한글 폰트 4개(MaruBuri, Freesentation, Geurimilgi, EduSeaum)는 한글·숫자·영문·
기본 기호만 들어있다. 일기 원문이 중국어·일본어 한자·아랍 문자 등이면 그 글자
자리에 빈 글리프(네모박스)가 찍힌다.

언어 하나씩("중국어 폰트 추가") 대응하면 다음 언어가 또 나올 때마다 다시 손봐야
한다. 그 대신 여러 스크립트를 한 파일에 합쳐 둔 Go Noto Current(OFL, Noto 계열
병합판 — https://github.com/satbyy/go-noto-universal)를 폴백으로 하나만 둔다.
한글은 이미 기본 폰트가 가지고 있어 겹치지 않고, 기본 폰트에 없는 글자만
이 폰트로 넘어간다.
"""

import os

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

FALLBACK_FONT_NAME = "GoNotoCurrent"
_FONT_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "assets", "fonts", "GoNotoCurrent-Regular.ttf"
)

_registered = False
_fallback_supported = None   # 코드포인트 -> 글리프. 폴백 폰트가 실제로 가진 것만.
_primary_supported = {}      # 기본 폰트 이름 -> 코드포인트 맵 (ensure_fonts() 가 등록한 뒤에만 조회 가능)


def ensure_font():
    """폴백 폰트를 한 번만 등록한다."""
    global _registered, _fallback_supported
    if not _registered:
        pdfmetrics.registerFont(TTFont(FALLBACK_FONT_NAME, _FONT_PATH))
        _fallback_supported = pdfmetrics.getFont(FALLBACK_FONT_NAME).face.charToGlyph
        _registered = True
    return FALLBACK_FONT_NAME


def _primary_charmap(primary_font):
    """기본 폰트가 가진 글자 집합. render.ensure_fonts() 가 먼저 등록해 둬야 한다."""
    cached = _primary_supported.get(primary_font)
    if cached is None:
        cached = pdfmetrics.getFont(primary_font).face.charToGlyph
        _primary_supported[primary_font] = cached
    return cached


def split_runs(text, primary_font):
    """
    text 를 (조각, 폴백여부) 리스트로 나눈다.

    기본 폰트가 가진 글자는 그대로, 기본 폰트엔 없지만 폴백 폰트엔 있는 글자만
    폴백으로 묶는다. 둘 다 없는 글자(아주 드문 경우)는 기본 폰트 조각에 남겨
    빈 글리프로 찍히게 둔다 — 어느 폰트를 써도 못 찍는 건 똑같고, 조각을
    더 쪼개 봐야 얻는 게 없다.
    """
    if not text:
        return []

    ensure_font()
    primary_map = _primary_charmap(primary_font)

    runs = []
    cur_chars = []
    cur_fallback = None

    for ch in text:
        cp = ord(ch)
        need_fallback = cp not in primary_map and cp in _fallback_supported
        if cur_fallback is None or need_fallback == cur_fallback:
            cur_chars.append(ch)
            cur_fallback = need_fallback
        else:
            runs.append(("".join(cur_chars), cur_fallback))
            cur_chars = [ch]
            cur_fallback = need_fallback

    if cur_chars:
        runs.append(("".join(cur_chars), cur_fallback))
    return runs
