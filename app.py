"""LinguaShift API + web page.

Run locally:  uvicorn app:app --reload   then open http://127.0.0.1:8000
The pipeline runs in three requests (localize -> review -> escalate) so each one stays well
inside a serverless time limit and the page can show progress. Nothing is stored on the server.
"""
from __future__ import annotations

from pathlib import Path
from typing import Literal

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, model_validator

from linguashift import pipeline, segments
from linguashift.checks import LANGS
from linguashift.llm import LLM, LLMError, Usage, price

STATIC = Path(__file__).resolve().parent / "static"
SAMPLES = Path(__file__).resolve().parent / "samples"

app = FastAPI(title="LinguaShift", version="1.0.0")
llm = LLM()
app.mount("/static", StaticFiles(directory=STATIC), name="static")

Lang = Literal["en", "hi", "mr", "ta", "bn"]


class Options(BaseModel):
    adapt_names: bool = False
    adapt_culture: bool = True
    glossary: str = Field(default="", max_length=1500)


class Line(BaseModel):
    id: int = Field(ge=1, le=10_000)
    start: float | None = None
    end: float | None = None
    speaker: str = Field(default="", max_length=60)
    text: str = Field(min_length=1, max_length=segments.MAX_CHARS)


class Job(BaseModel):
    source: Lang = "en"
    target: Lang = "hi"
    options: Options = Options()

    @model_validator(mode="after")
    def different_langs(self):
        if self.source == self.target:
            raise ValueError("Pick a target language different from the source.")
        if self.target == "en":
            raise ValueError("Target must be an Indian language.")
        return self


class LocalizeIn(Job):
    lines: list[Line] = Field(min_length=1, max_length=segments.MAX_LINES)
    tier: Literal["cheap", "strong"] = "cheap"  # "strong" is used by eval/compare_models.py


class Pair(BaseModel):
    id: int
    source: str = Field(max_length=segments.MAX_CHARS)
    text: str = Field(max_length=2000)
    start: float | None = None
    end: float | None = None
    speaker: str = Field(default="", max_length=60)
    issue: str = Field(default="", max_length=500)
    reasons: list[str] = []
    scores: dict[str, int | None] = {}


class ReviewIn(Job):
    pairs: list[Pair] = Field(min_length=1, max_length=segments.MAX_LINES)


class EscalateIn(Job):
    flagged: list[Pair] = Field(min_length=1, max_length=segments.MAX_LINES)
    scene: list[Line] = Field(min_length=1, max_length=segments.MAX_LINES)


class ParseIn(BaseModel):
    text: str = Field(max_length=60_000)


class ExportLine(BaseModel):
    start: float | None = None
    end: float | None = None
    speaker: str = ""
    final: str = Field(max_length=2000)


class ExportIn(BaseModel):
    format: Literal["srt", "txt"]
    lines: list[ExportLine] = Field(min_length=1, max_length=segments.MAX_LINES)


def _ai(fn):
    try:
        return fn()
    except LLMError as e:
        raise HTTPException(503, str(e)) from e


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/health")
def health():
    tiers = {t: {"model": llm.model_name(t), "price": price(llm.model_name(t))} for t in ("cheap", "strong")}
    return {"status": "ok", "ai": llm.ready, "tiers": tiers,
            "languages": {k: v["name"] for k, v in LANGS.items()}}


@app.get("/api/samples")
def samples():
    out = []
    for p in sorted(SAMPLES.glob("*.*")):
        if p.suffix in (".srt", ".txt"):
            head = p.read_text(encoding="utf-8").splitlines()[0].lstrip("# ").strip() if p.suffix == ".txt" else ""
            name = p.stem.split("-", 1)[-1].replace("-", " ").capitalize()
            out.append({"file": p.name, "title": head or name,
                        "text": p.read_text(encoding="utf-8")})
    return out


@app.post("/api/parse")
def parse(body: ParseIn):
    try:
        kind, lines = segments.parse(body.text)
    except segments.InputError as e:
        raise HTTPException(422, str(e)) from e
    return {"kind": kind, "lines": lines}


@app.post("/api/localize")
def localize(body: LocalizeIn):
    usage = Usage()
    lines = [ln.model_dump() for ln in body.lines]
    opts = body.options.model_dump()
    out = _ai(lambda: pipeline.localize(llm, lines, body.source, body.target, opts, usage, tier=body.tier))
    return {"lines": out, "usage": usage.total()}


@app.post("/api/review")
def review(body: ReviewIn):
    usage = Usage()
    pairs = [p.model_dump() for p in body.pairs]
    out = _ai(lambda: pipeline.review(llm, pairs, body.source, body.target, body.options.model_dump(), usage))
    return {"lines": out, "usage": usage.total()}


@app.post("/api/escalate")
def escalate(body: EscalateIn):
    usage = Usage()
    flagged = [f.model_dump() for f in body.flagged]
    scene = [ln.model_dump() for ln in body.scene]
    out = _ai(lambda: pipeline.escalate(llm, flagged, scene, body.source, body.target,
                                        body.options.model_dump(), usage))
    return {"lines": out, "usage": usage.total()}


@app.post("/api/export", response_class=PlainTextResponse)
def export(body: ExportIn):
    lines = [ln.model_dump() for ln in body.lines]
    try:
        return segments.to_srt(lines) if body.format == "srt" else segments.to_script(lines)
    except segments.InputError as e:
        raise HTTPException(422, str(e)) from e
