"""Rule-based checks that need no AI: they catch problems a judge model can miss
(wrong script, lost numbers or tags, subtitles too fast to read)."""
from __future__ import annotations

import re
import unicodedata

LANGS = {
    "en": {"name": "English", "script": "Latin"},
    "hi": {"name": "Hindi", "script": "Devanagari"},
    "mr": {"name": "Marathi", "script": "Devanagari"},
    "ta": {"name": "Tamil", "script": "Tamil"},
    "bn": {"name": "Bengali", "script": "Bengali"},
}
SCRIPT_RANGES = {
    "Devanagari": (0x0900, 0x097F),
    "Bengali": (0x0980, 0x09FF),
    "Tamil": (0x0B80, 0x0BFF),
}
# Native digits -> ASCII, so "৫০০" and "500" compare equal
DIGITS = {}
for base in (0x0966, 0x09E6, 0x0BE6):
    for i in range(10):
        DIGITS[chr(base + i)] = str(i)
NUM = re.compile(r"\d+(?:[.,]\d+)*")
TAG = re.compile(r"\[[^\]]+\]|\{[^}]+\}|<[^>]+>")

MAX_CPS = 17          # characters per second a viewer can comfortably read
MAX_LINE_CHARS = 42   # per subtitle row; two rows allowed


def visible_len(text: str) -> int:
    """Length as a reader sees it: vowel signs and viramas don't count as extra letters."""
    return sum(1 for ch in text if not unicodedata.category(ch).startswith("M") and not ch.isspace())


def numbers(text: str) -> list[str]:
    text = "".join(DIGITS.get(c, c) for c in text)
    return sorted(n.replace(",", "") for n in NUM.findall(text))


def script_share(text: str, script: str) -> float:
    lo, hi = SCRIPT_RANGES[script]
    letters = [c for c in text if c.isalpha()]
    if not letters:
        return 1.0
    return sum(lo <= ord(c) <= hi for c in letters) / len(letters)


def check_line(source: str, target: str, target_lang: str, start: float | None = None,
               end: float | None = None, adapt_culture: bool = True) -> list[dict]:
    """Return a list of {"code", "level": "error"|"warn", "message"}."""
    issues = []
    target = (target or "").strip()
    if not target:
        return [{"code": "empty", "level": "error", "message": "No translation."}]
    script = LANGS[target_lang]["script"]
    if script in SCRIPT_RANGES:
        share = script_share(TAG.sub("", target), script)  # [sound tags] stay in English by design
        if share < 0.6:
            issues.append({"code": "script", "level": "error",
                           "message": f"Only {share:.0%} of the letters are in {script} script."})
    if source.strip() == target:
        issues.append({"code": "unchanged", "level": "error", "message": "Same as the source line."})
    src_n, tgt_n = numbers(source), numbers(target)
    if src_n != tgt_n:
        # With cultural adaptation on, "$500" may correctly become "₹40,000": warn, don't fail
        issues.append({"code": "numbers", "level": "warn" if adapt_culture else "error",
                       "message": f"Numbers differ: source {src_n or 'none'}, translation {tgt_n or 'none'}."})
    missing = [t for t in TAG.findall(source) if t not in target]
    if missing:
        issues.append({"code": "tags", "level": "error", "message": f"Missing tag {missing[0]}."})
    if start is not None and end is not None and end > start:
        n = visible_len(target)
        cps = n / (end - start)
        if cps > MAX_CPS:
            issues.append({"code": "speed", "level": "warn",
                           "message": f"{cps:.0f} characters per second; viewers read about {MAX_CPS}. Shorten it."})
        if n > MAX_LINE_CHARS * 2:
            issues.append({"code": "length", "level": "warn",
                           "message": f"{n} characters won't fit in two subtitle rows of {MAX_LINE_CHARS}."})
    return issues
