"""Cheap model vs strong model vs LinguaShift's routing, on the bundled sample scenes.

    python eval/compare_models.py                       # uses GOOGLE_API_KEY locally
    python eval/compare_models.py --api https://linguashift-three.vercel.app   # or a deployed copy

For each scene and target language it runs three strategies and scores every line with the
same judge (the cheap model, temperature 0), so the scores are comparable:
  cheap-only   every line by the cheap model
  strong-only  every line by the strong model
  routed       cheap model first, only flagged lines redone by the strong model (the app's default)
Writes eval/results.md.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from linguashift import pipeline, segments  # noqa: E402
from linguashift.llm import LLM, Usage  # noqa: E402

RUNS = [("01-the-wedding-deal.txt", "en", "hi"), ("02-last-train.srt", "en", "ta"), ("03-maa-ki-chitthi.txt", "hi", "bn")]
OPTS = {"adapt_culture": True, "adapt_names": False, "glossary": ""}


class Remote:
    """Same three steps, through a deployed copy's API."""

    def __init__(self, base):
        self.base = base.rstrip("/")

    def post(self, path, body):
        r = httpx.post(self.base + path, json=body, timeout=120)
        r.raise_for_status()
        return r.json()

    def localize(self, lines, src, tgt, tier):
        out = self.post("/api/localize", {"source": src, "target": tgt, "options": OPTS, "lines": lines, "tier": tier})
        return out["lines"], out["usage"]["usd"]

    def review(self, pairs, src, tgt):
        out = self.post("/api/review", {"source": src, "target": tgt, "options": OPTS, "pairs": pairs})
        return out["lines"], out["usage"]["usd"]

    def escalate(self, flagged, scene, src, tgt):
        out = self.post("/api/escalate", {"source": src, "target": tgt, "options": OPTS, "flagged": flagged, "scene": scene})
        return out["lines"], out["usage"]["usd"]


class Local:
    def __init__(self):
        self.llm = LLM()

    def localize(self, lines, src, tgt, tier):
        u = Usage()
        return pipeline.localize(self.llm, lines, src, tgt, OPTS, u, tier=tier), u.total()["usd"]

    def review(self, pairs, src, tgt):
        u = Usage()
        return pipeline.review(self.llm, pairs, src, tgt, OPTS, u), u.total()["usd"]

    def escalate(self, flagged, scene, src, tgt):
        u = Usage()
        return pipeline.escalate(self.llm, flagged, scene, src, tgt, OPTS, u), u.total()["usd"]


def run(engine, lines, src, tgt, strategy):
    loc, cost = engine.localize(lines, src, tgt, "strong" if strategy == "strong-only" else "cheap")
    pairs = [{"id": ln["id"], "source": ln["text"], "text": lo["text"], "start": ln["start"], "end": ln["end"]}
             for ln, lo in zip(lines, loc)]
    rev, c = engine.review(pairs, src, tgt)
    cost += c
    final = {r["id"]: r for r in rev}
    flagged_first = sum(r["flagged"] for r in rev)
    if strategy == "routed" and flagged_first:
        flagged = [{**p, **r, "speaker": ln["speaker"]} for p, r, ln in zip(pairs, rev, lines) if r["flagged"]]
        esc, c = engine.escalate(flagged, lines, src, tgt)
        cost += c
        for e in esc:
            if e["kept"] == "strong":
                final[e["id"]] = e["candidate"]
    scores = [sum(v or 0 for v in r["scores"].values()) / 3 for r in final.values()]
    return {"avg": sum(scores) / len(scores), "flagged": sum(r["flagged"] for r in final.values()),
            "flagged_first": flagged_first, "usd": cost, "lines": len(lines)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", help="base URL of a deployed LinguaShift")
    args = ap.parse_args()
    engine = Remote(args.api) if args.api else Local()
    rows = []
    for file, src, tgt in RUNS:
        _, lines = segments.parse((ROOT / "samples" / file).read_text(encoding="utf-8"))
        for strategy in ("cheap-only", "strong-only", "routed"):
            r = run(engine, lines, src, tgt, strategy)
            rows.append({"scene": file, "pair": f"{src}->{tgt}", "strategy": strategy, **r})
            print(json.dumps(rows[-1]))
    out = ["| Scene | Pair | Strategy | Lines | Avg score /5 | Still flagged | Cost (USD) |", "|---|---|---|---|---|---|---|"]
    for r in rows:
        out.append(f"| {r['scene']} | {r['pair']} | {r['strategy']} | {r['lines']} | {r['avg']:.2f} | "
                   f"{r['flagged']} | {r['usd']:.4f} |")
    (ROOT / "eval" / "results.md").write_text("\n".join(out) + "\n", encoding="utf-8")
    print("\n".join(out))


if __name__ == "__main__":
    main()
