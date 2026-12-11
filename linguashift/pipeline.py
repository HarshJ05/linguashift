"""The localization loop.

1. localize   every line with the cheap model, in one call, with the whole scene as context
2. review     back-translate each line (cheap model), then an LLM judge scores meaning,
              tone and fluency 1-5; rule-based checks run alongside
3. escalate   lines that score low or fail a check are rewritten by the strong model,
              using the judge's notes, then reviewed again; the better version wins

Only the hard lines reach the strong model, which is what keeps the cost down.
"""
from __future__ import annotations

import json

from .checks import LANGS, check_line
from .llm import LLM, Usage

PASS_SCORE = 4  # a line needs at least 4/5 on meaning, tone and fluency


def _lang(code: str) -> str:
    return LANGS[code]["name"]


def _scene(lines: list[dict]) -> str:
    return "\n".join(f"{ln['id']}. " + (f"{ln['speaker']}: " if ln.get("speaker") else "") + ln["text"]
                     for ln in lines)


def localize_system(source: str, target: str, opts: dict) -> str:
    t = _lang(target)
    rules = [
        f"You localize scripts and subtitles for Indian audio and video dramas (micro-dramas, web series) "
        f"from {_lang(source)} into {t}.",
        "Localize, don't translate word for word. Keep each line's meaning, emotion and intent, and write it "
        f"the way people actually speak {t} today.",
        "Replace idioms with a natural {t} idiom or plain phrasing that carries the same feeling. Never keep "
        "an English idiom that makes no sense when translated literally.".replace("{t}", t),
        "Match the register: friends tease, elders get respect (आप/நீங்கள்/আপনি/तुम्ही where it fits), "
        "anger stays sharp. Keep it short enough to read as a subtitle.",
        "Keep numbers, [sound tags], {placeholders} and <i> tags exactly.",
    ]
    if target in ("hi", "mr"):
        rules.append("Prefer everyday spoken words over heavily Sanskritized ones unless the character is formal. "
                     "Common English loanwords people really use (phone, office, sorry) are fine.")
    if opts.get("adapt_names"):
        rules.append("Change foreign character names to natural Indian names, and use the same new name "
                     "every time it appears.")
    else:
        rules.append("Keep character names as they are, written in the target script.")
    if opts.get("adapt_culture"):
        rules.append("Adapt references an Indian viewer wouldn't connect with (festivals, food, sports, money, "
                     "units) to a familiar equivalent; convert currency to rupees with a sensible amount.")
    else:
        rules.append("Keep cultural references as they are; only translate them.")
    if opts.get("glossary"):
        rules.append("Follow this glossary exactly:\n" + opts["glossary"].strip()[:1500])
    rules.append('Return JSON: {"lines": [{"id": <number>, "text": "<localized line, no speaker name>", '
                 '"note": "<one short English sentence on what you adapted and why, or empty>", '
                 '"hard": <true if the line has an idiom, pun, wordplay or cultural reference that was hard to '
                 'carry over>}]} with one entry per input line, same ids, same order.')
    return "\n- ".join([rules[0]] + rules[1:])


def localize(llm: LLM, lines: list[dict], source: str, target: str, opts: dict, usage: Usage,
             tier: str = "cheap", feedback: dict | None = None, context: list[dict] | None = None) -> list[dict]:
    system = localize_system(source, target, opts)
    prompt = ""
    if context and len(context) != len(lines):
        prompt += "The full scene, for context only:\n" + _scene(context) + "\n\n"
    prompt += "Localize these lines:\n" + _scene(lines)
    if feedback:
        prompt += ("\n\nAn earlier version of these lines was rejected by a reviewer. Their notes, by line id "
                   "(fix these problems):\n" + json.dumps(feedback, ensure_ascii=False))
    out = llm.json(tier, system, prompt, usage, stage="localize" if tier == "cheap" else "redo", temperature=0.5)
    by_id = {int(x.get("id", -1)): x for x in out.get("lines", []) if str(x.get("id", "")).lstrip("-").isdigit()}
    # The model that actually answered (a fallback may have stepped in)
    model = usage.calls[-1]["model"] if usage.calls else llm.model_name(tier)
    result = []
    for ln in lines:
        got = by_id.get(ln["id"], {})
        result.append({"id": ln["id"], "text": (got.get("text") or "").strip(), "note": got.get("note") or "",
                       "hard": bool(got.get("hard")), "model": model, "tier": tier})
    return result


def review(llm: LLM, pairs: list[dict], source: str, target: str, opts: dict, usage: Usage) -> list[dict]:
    """pairs: [{"id", "source", "text", "start", "end"}]. Adds back_translation, scores, issue, checks, flagged."""
    s, t = _lang(source), _lang(target)
    bt_system = (f"Translate each {t} line back into {s} as literally as possible, so a reviewer who doesn't "
                 f"read {t} can see exactly what it says. Do not smooth it out or fix it. "
                 'Return JSON: {"lines": [{"id": <number>, "text": "<literal back-translation>"}]}.')
    bt_prompt = "\n".join(f"{p['id']}. {p['text']}" for p in pairs)
    bt = llm.json("cheap", bt_system, bt_prompt, usage, stage="back-translate", temperature=0.0)
    bt_by_id = {int(x["id"]): x.get("text", "") for x in bt.get("lines", []) if str(x.get("id", "")).isdigit()}

    judge_system = (
        f"You review {s}-to-{t} localization of drama dialogue for an Indian streaming audience. For every line, "
        "compare the original, the localized line and its literal back-translation, and score 1-5:\n"
        "- meaning: does it say the same thing, with nothing important added or lost? (5 = same intent)\n"
        f"- tone: same emotion and register (anger, teasing, respect, sarcasm)? (5 = a viewer feels the same)\n"
        f"- fluency: would a native {t} speaker say it this way? (5 = completely natural; 2 = literal, stiff)\n"
        "Adapting an idiom or a cultural reference is GOOD when the intent survives; don't punish it on meaning. "
        "Be strict: 5 is rare, give 3 or lower when something is clearly wrong. "
        'Return JSON: {"lines": [{"id": <number>, "meaning": <1-5>, "tone": <1-5>, "fluency": <1-5>, '
        '"issue": "<if any score is below 4: one short English sentence naming the problem; else empty>"}]}.')
    rows = [{"id": p["id"], "original": p["source"], "localized": p["text"], "back_translation": bt_by_id.get(p["id"], "")}
            for p in pairs]
    judged = llm.json("cheap", judge_system, json.dumps(rows, ensure_ascii=False), usage, stage="judge", temperature=0.0)
    j_by_id = {int(x["id"]): x for x in judged.get("lines", []) if str(x.get("id", "")).isdigit()}

    out = []
    for p in pairs:
        j = j_by_id.get(p["id"], {})
        scores = {k: _score(j.get(k)) for k in ("meaning", "tone", "fluency")}
        checks = check_line(p["source"], p["text"], target, p.get("start"), p.get("end"),
                            adapt_culture=bool(opts.get("adapt_culture")))
        low = [k for k, v in scores.items() if v is None or v < PASS_SCORE]
        errors = [c for c in checks if c["level"] == "error"]
        reasons = [f"low {k}" for k in low] + [c["code"] for c in errors]
        out.append({"id": p["id"], "back_translation": bt_by_id.get(p["id"], ""), "scores": scores,
                    "issue": (j.get("issue") or "").strip(), "checks": checks,
                    "flagged": bool(reasons), "reasons": reasons})
    return out


def _score(v) -> int | None:
    try:
        v = int(round(float(v)))
    except (TypeError, ValueError):
        return None
    return min(5, max(1, v))


def total(scores: dict) -> int:
    return sum(v or 0 for v in scores.values())


def escalate(llm: LLM, flagged: list[dict], scene: list[dict], source: str, target: str, opts: dict,
             usage: Usage) -> list[dict]:
    """flagged: [{"id","source","speaker","text","start","end","issue","reasons","scores"}] from a first pass.
    Rewrites them with the strong model, reviews the rewrite, and keeps whichever version scores higher."""
    src_lines = [{"id": f["id"], "speaker": f.get("speaker", ""), "text": f["source"]} for f in flagged]
    feedback = {f["id"]: {"rejected": f["text"], "problem": f.get("issue") or ", ".join(f.get("reasons", []))}
                for f in flagged}
    redo = localize(llm, src_lines, source, target, opts, usage, tier="strong", feedback=feedback, context=scene)
    pairs = [{"id": f["id"], "source": f["source"], "text": r["text"], "start": f.get("start"), "end": f.get("end")}
             for f, r in zip(flagged, redo)]
    reviewed = review(llm, pairs, source, target, opts, usage)
    results = []
    for f, r, rv in zip(flagged, redo, reviewed):
        better = total(rv["scores"]) >= total(f.get("scores", {})) and r["text"]
        results.append({"id": f["id"], "kept": "strong" if better else "cheap",
                        "candidate": {**r, **rv}})
    return results
