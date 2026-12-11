"""Turn an .srt file or a plain script into numbered lines, and back again.

A line is a dict: {"id", "start", "end", "speaker", "text"}. start/end are seconds
(floats) for subtitles and None for scripts. speaker is "" when the line has none.
"""
from __future__ import annotations

import re

TIME = re.compile(r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})")
ARROW = re.compile(rf"{TIME.pattern}\s*-->\s*{TIME.pattern}")
# "RAHUL: text" or "Rahul (softly): text" — a short name before a colon
SPEAKER = re.compile(r"^\s*([A-Za-zऀ-෿][\w .'ऀ-෿-]{0,24}?)\s*(\([^)]{0,30}\))?\s*:\s+(.+)$")

MAX_LINES = 60
MAX_CHARS = 400


class InputError(ValueError):
    pass


def _secs(h, m, s, ms) -> float:
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms.ljust(3, "0")) / 1000


def fmt_time(t: float) -> str:
    ms = round(t * 1000)
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def is_srt(text: str) -> bool:
    return bool(ARROW.search(text))


def _split_speaker(text: str) -> tuple[str, str]:
    m = SPEAKER.match(text)
    if not m:
        return "", text.strip()
    name, direction, rest = m.group(1).strip(), (m.group(2) or ""), m.group(3).strip()
    # Avoid treating "Note: ..." style prose or long clauses as a speaker
    if len(name.split()) > 3:
        return "", text.strip()
    lead = re.match(r"^(\([^)]{0,30}\))\s*(.+)$", rest)  # "KABIR: (quietly) text"
    if lead and not direction:
        direction, rest = lead.group(1), lead.group(2)
    return (f"{name} {direction}".strip(), rest)


def parse_srt(text: str) -> list[dict]:
    lines, blocks = [], re.split(r"\r?\n\s*\r?\n", text.strip())
    for block in blocks:
        rows = [r for r in block.splitlines() if r.strip()]
        idx = next((i for i, r in enumerate(rows) if ARROW.search(r)), None)
        if idx is None:
            continue
        m = ARROW.search(rows[idx])
        g = m.groups()
        body = " ".join(r.strip() for r in rows[idx + 1:])
        if not body:
            continue
        speaker, body = _split_speaker(body)
        lines.append({"id": len(lines) + 1, "start": _secs(*g[:4]), "end": _secs(*g[4:]),
                      "speaker": speaker, "text": body})
    return lines


def parse_script(text: str) -> list[dict]:
    lines = []
    for raw in text.splitlines():
        raw = raw.strip()
        if not raw or raw.startswith("#"):  # blank lines and "# title" comments
            continue
        speaker, body = _split_speaker(raw)
        lines.append({"id": len(lines) + 1, "start": None, "end": None, "speaker": speaker, "text": body})
    return lines


def parse(text: str) -> tuple[str, list[dict]]:
    """Return ("srt" | "script", lines). Raises InputError for empty or oversized input."""
    if not text or not text.strip():
        raise InputError("Paste a script or upload an .srt file first.")
    kind = "srt" if is_srt(text) else "script"
    lines = parse_srt(text) if kind == "srt" else parse_script(text)
    if not lines:
        raise InputError("No lines found. For subtitles, each block needs a 00:00:01,000 --> 00:00:03,000 line.")
    if len(lines) > MAX_LINES:
        raise InputError(f"This demo handles up to {MAX_LINES} lines at a time; yours has {len(lines)}. "
                         "Split the episode into scenes.")
    long = [ln["id"] for ln in lines if len(ln["text"]) > MAX_CHARS]
    if long:
        raise InputError(f"Line {long[0]} is longer than {MAX_CHARS} characters. Break it up first.")
    return kind, lines


def to_srt(lines: list[dict], wrap: int = 42) -> str:
    out = []
    for n, ln in enumerate(lines, 1):
        if ln.get("start") is None or ln.get("end") is None:
            raise InputError("SRT export needs timings. This input was a script, so export it as text.")
        text = ln.get("final") or ln.get("text", "")
        if ln.get("speaker") and ln.get("keep_speaker", False):
            text = f"{ln['speaker']}: {text}"
        out.append(f"{n}\n{fmt_time(ln['start'])} --> {fmt_time(ln['end'])}\n{wrap_text(text, wrap)}\n")
    return "\n".join(out)


def to_script(lines: list[dict]) -> str:
    rows = []
    for ln in lines:
        text = ln.get("final") or ln.get("text", "")
        rows.append(f"{ln['speaker']}: {text}" if ln.get("speaker") else text)
    return "\n".join(rows) + "\n"


def wrap_text(text: str, width: int = 42) -> str:
    """Break a subtitle into at most two lines near the middle, at a space."""
    text = " ".join(text.split())
    if len(text) <= width or " " not in text:
        return text
    mid = len(text) // 2
    spaces = [i for i, c in enumerate(text) if c == " "]
    cut = min(spaces, key=lambda i: abs(i - mid))
    return text[:cut] + "\n" + text[cut + 1:]
