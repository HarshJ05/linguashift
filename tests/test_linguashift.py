import json

import httpx
import pytest
from fastapi.testclient import TestClient

import app as appmod
from linguashift import checks, pipeline, segments
from linguashift.llm import LLM, LLMError, Usage, parse_json

SRT = """1
00:00:01,000 --> 00:00:03,200
RIYA: Hold the door!

2
00:00:03,400 --> 00:00:05,000
Break a leg tomorrow.
"""


# ---------- segments ----------

def test_parse_srt_reads_timings_and_speakers():
    kind, lines = segments.parse(SRT)
    assert kind == "srt" and len(lines) == 2
    assert lines[0] == {"id": 1, "start": 1.0, "end": 3.2, "speaker": "RIYA", "text": "Hold the door!"}
    assert lines[1]["speaker"] == ""


def test_parse_script_skips_title_and_keeps_stage_direction():
    kind, lines = segments.parse("# Title\nKABIR: (quietly) It's complicated.\n\nJust narration here.")
    assert kind == "script"
    assert [ln["speaker"] for ln in lines] == ["KABIR (quietly)", ""]
    assert lines[0]["text"] == "It's complicated." and lines[0]["start"] is None


def test_parse_hindi_speaker():
    _, lines = segments.parse("माँ: बेटा, खाना खाया?")
    assert lines[0]["speaker"] == "माँ" and lines[0]["text"] == "बेटा, खाना खाया?"


def test_parse_rejects_empty_and_too_long():
    with pytest.raises(segments.InputError):
        segments.parse("   ")
    with pytest.raises(segments.InputError, match="up to"):
        segments.parse("\n".join(f"line {i}" for i in range(segments.MAX_LINES + 1)))


def test_srt_round_trip_and_wrap():
    _, lines = segments.parse(SRT)
    lines[1]["final"] = "कल के इंटरव्यू के लिए ढेर सारी शुभकामनाएँ, तुम ज़रूर अच्छा करोगे"
    out = segments.to_srt(lines)
    assert "00:00:03,400 --> 00:00:05,000" in out
    assert out.split("\n\n")[1].count("\n") >= 3  # long line wrapped onto two rows
    assert segments.parse(out)[1][1]["start"] == 3.4


def test_srt_export_needs_timings():
    with pytest.raises(segments.InputError):
        segments.to_srt([{"start": None, "end": None, "final": "x"}])


def test_fmt_time():
    assert segments.fmt_time(3725.5) == "01:02:05,500"


# ---------- rule checks ----------

def test_visible_len_ignores_vowel_signs():
    assert checks.visible_len("किताब") == 3  # क ि त ा ब -> 3 letters a reader sees


def test_checks_catch_wrong_script_and_lost_tag():
    issues = checks.check_line("[laughs] See you", "See you", "hi")
    assert {"script", "tags"} <= {i["code"] for i in issues}
    assert "unchanged" in {i["code"] for i in checks.check_line("Okay", "Okay", "hi")}


def test_numbers_match_across_native_digits():
    assert checks.numbers("Rs ৫০০ now") == checks.numbers("500 now")
    issues = checks.check_line("You owe me $500", "तुम पर ₹40,000 बाकी हैं", "hi", adapt_culture=True)
    assert [i["level"] for i in issues if i["code"] == "numbers"] == ["warn"]
    issues = checks.check_line("You owe me $500", "तुम पर ₹40,000 बाकी हैं", "hi", adapt_culture=False)
    assert [i["level"] for i in issues if i["code"] == "numbers"] == ["error"]


def test_reading_speed_warning():
    fast = checks.check_line("Go.", "तुम्हें अभी इसी वक्त यहाँ से निकल जाना चाहिए", "hi", start=0, end=1)
    assert any(i["code"] == "speed" for i in fast)
    slow = checks.check_line("Go.", "जाओ।", "hi", start=0, end=2)
    assert slow == []


# ---------- pipeline with a scripted model ----------

class FakeLLM:
    """Answers by stage; records calls."""

    def __init__(self, judge_scores=None, redo_scores=None):
        self.calls = []
        self.judge_scores = judge_scores or {}
        self.redo_scores = redo_scores or {}
        self.redo_done = False

    ready = True

    def model_name(self, tier):
        return {"cheap": "lite", "strong": "big"}[tier]

    def json(self, tier, system, prompt, usage, stage, **kw):
        self.calls.append((stage, tier, system, prompt))
        usage.add(stage, tier, self.model_name(tier), 100, 50)
        ids = [int(x.split(".")[0]) for x in prompt.split("Localize these lines:\n")[-1].splitlines()
               if x[:1].isdigit()] if stage in ("localize", "redo") else None
        if stage == "localize":
            return {"lines": [{"id": i, "text": f"हिंदी {i}", "note": "", "hard": i == 2} for i in ids]}
        if stage == "redo":
            self.redo_done = True
            return {"lines": [{"id": i, "text": f"बेहतर {i}", "note": "fixed idiom"} for i in ids]}
        if stage == "back-translate":
            ids = [int(x.split(".")[0]) for x in prompt.splitlines()]
            return {"lines": [{"id": i, "text": f"back {i}"} for i in ids]}
        if stage == "judge":
            rows = json.loads(prompt)
            table = self.redo_scores if self.redo_done else self.judge_scores
            return {"lines": [{"id": r["id"], **table.get(r["id"], {"meaning": 5, "tone": 5, "fluency": 5}),
                               "issue": "literal idiom" if r["id"] in table else ""} for r in rows]}
        raise AssertionError(stage)


LINES = [{"id": 1, "start": None, "end": None, "speaker": "A", "text": "Hold the door!"},
         {"id": 2, "start": None, "end": None, "speaker": "", "text": "Break a leg."}]


def test_localize_keeps_ids_and_model():
    fake, usage = FakeLLM(), Usage()
    out = pipeline.localize(fake, LINES, "en", "hi", {"adapt_culture": True}, usage)
    assert [o["id"] for o in out] == [1, 2] and out[1]["hard"] and out[0]["model"] == "lite"
    system = fake.calls[0][2]
    assert "Hindi" in system and "idiom" in system and "rupees" in system


def test_prompt_options_change_instructions():
    s = pipeline.localize_system("en", "ta", {"adapt_names": True, "adapt_culture": False, "glossary": "Kabir = கபீர்"})
    assert "Indian names" in s and "Keep cultural references" in s and "கபீர்" in s and "Tamil" in s


def test_review_flags_low_scores_and_rule_failures():
    fake, usage = FakeLLM(judge_scores={2: {"meaning": 5, "tone": 3, "fluency": 2}}), Usage()
    pairs = [{"id": 1, "source": "Hold the door!", "text": "दरवाज़ा रोको!"},
             {"id": 2, "source": "Break a leg.", "text": "टांग तोड़ दो।"}]
    out = pipeline.review(fake, pairs, "en", "hi", {}, usage)
    assert out[0]["flagged"] is False and out[0]["back_translation"] == "back 1"
    assert out[1]["flagged"] and out[1]["reasons"] == ["low tone", "low fluency"]
    assert [c[0] for c in fake.calls] == ["back-translate", "judge"]


def test_escalate_keeps_strong_version_when_it_scores_higher():
    fake = FakeLLM(redo_scores={})  # redo judged 5/5/5
    flagged = [{"id": 2, "source": "Break a leg.", "speaker": "", "text": "टांग तोड़ दो।",
                "issue": "literal idiom", "reasons": ["low fluency"], "scores": {"meaning": 5, "tone": 3, "fluency": 2}}]
    out = pipeline.escalate(fake, flagged, LINES, "en", "hi", {}, Usage())
    assert out[0]["kept"] == "strong" and out[0]["candidate"]["text"] == "बेहतर 2"
    stages = [(c[0], c[1]) for c in fake.calls]
    assert stages[0] == ("redo", "strong")
    redo_prompt = fake.calls[0][3]
    assert "literal idiom" in redo_prompt and "full scene" in redo_prompt


def test_escalate_keeps_cheap_when_strong_is_worse():
    fake = FakeLLM(redo_scores={2: {"meaning": 2, "tone": 2, "fluency": 2}})
    flagged = [{"id": 2, "source": "Break a leg.", "text": "x", "scores": {"meaning": 4, "tone": 4, "fluency": 3}}]
    out = pipeline.escalate(fake, flagged, LINES, "en", "hi", {}, Usage())
    assert out[0]["kept"] == "cheap"


# ---------- LLM client ----------

def test_parse_json_strips_fences():
    assert parse_json('```json\n{"a": 1}\n```') == {"a": 1}
    with pytest.raises(LLMError):
        parse_json("nope")


def test_llm_needs_key():
    with pytest.raises(LLMError, match="GOOGLE_API_KEY"):
        LLM(api_key="").json("cheap", "s", "p", Usage(), "x")


def test_llm_falls_back_and_counts_tokens(monkeypatch):
    seen = []

    def fake_post(url, json, headers, timeout):
        seen.append(url.split("/models/")[1].split(":")[0])
        if "lite" in url:
            return httpx.Response(503, text="busy", request=httpx.Request("POST", url))
        body = {"candidates": [{"content": {"parts": [{"text": '{"ok": true}'}]}}],
                "usageMetadata": {"promptTokenCount": 1000, "candidatesTokenCount": 200, "thoughtsTokenCount": 50}}
        return httpx.Response(200, json=body, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake_post)
    monkeypatch.setenv("CHEAP_MODELS", "gemini-3.5-flash-lite,gemini-3.5-flash")
    llm, usage = LLM(api_key="k", retries=0, backoff=0), Usage()
    assert llm.json("cheap", "s", "p", usage, "localize") == {"ok": True}
    assert seen == ["gemini-3.5-flash-lite", "gemini-3.5-flash"]
    call = usage.total()["calls"][0]
    assert call["model"] == "gemini-3.5-flash" and call["out"] == 250
    assert call["usd"] == pytest.approx(1000 * 0.75 / 1e6 + 250 * 4.50 / 1e6)


def test_llm_retries_without_thinking_setting(monkeypatch):
    bodies = []

    def fake_post(url, json, headers, timeout):
        bodies.append(json["generationConfig"])
        if "thinkingConfig" in json["generationConfig"]:
            return httpx.Response(400, text="Unknown field thinkingConfig", request=httpx.Request("POST", url))
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "{}"}]}}]},
                              request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake_post)
    assert LLM(api_key="k", retries=0).json("cheap", "s", "p", Usage(), "x") == {}
    assert "thinkingConfig" in bodies[0] and "thinkingConfig" not in bodies[1]


# ---------- API ----------

@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(appmod, "llm", FakeLLM(judge_scores={2: {"meaning": 4, "tone": 3, "fluency": 3}}))
    return TestClient(appmod.app)


def test_health_and_samples(client):
    h = client.get("/api/health").json()
    assert h["status"] == "ok" and "cheap" in h["tiers"]
    s = client.get("/api/samples").json()
    assert len(s) >= 3 and all(x["text"] for x in s)
    for sample in s:  # every bundled sample parses
        assert client.post("/api/parse", json={"text": sample["text"]}).status_code == 200


def test_full_flow_over_http(client):
    lines = client.post("/api/parse", json={"text": SRT}).json()["lines"]
    job = {"source": "en", "target": "hi", "options": {"adapt_culture": True}}
    loc = client.post("/api/localize", json={**job, "lines": lines}).json()
    assert len(loc["lines"]) == 2 and loc["usage"]["in"] == 100
    pairs = [{"id": ln["id"], "source": ln["text"], "text": lo["text"], "start": ln["start"], "end": ln["end"]}
             for ln, lo in zip(lines, loc["lines"])]
    rev = client.post("/api/review", json={**job, "pairs": pairs}).json()["lines"]
    flagged = [{**p, **r} for p, r in zip(pairs, rev) if r["flagged"]]
    assert [f["id"] for f in flagged] == [2]
    esc = client.post("/api/escalate", json={**job, "flagged": flagged, "scene": lines}).json()
    assert esc["lines"][0]["id"] == 2
    srt = client.post("/api/export", json={"format": "srt", "lines": [
        {"start": ln["start"], "end": ln["end"], "final": "पाठ"} for ln in lines]})
    assert srt.status_code == 200 and "00:00:01,000 --> 00:00:03,200" in srt.text


def test_api_validation(client):
    bad = client.post("/api/localize", json={"source": "hi", "target": "hi", "lines": [{"id": 1, "text": "x"}]})
    assert bad.status_code == 422
    assert client.post("/api/parse", json={"text": ""}).status_code == 422
    assert client.post("/api/export", json={"format": "srt", "lines": [{"final": "x"}]}).status_code == 422


def test_api_reports_missing_key(monkeypatch):
    monkeypatch.setattr(appmod, "llm", LLM(api_key=""))
    r = TestClient(appmod.app).post("/api/localize", json={"lines": [{"id": 1, "text": "Hi"}]})
    assert r.status_code == 503 and "GOOGLE_API_KEY" in r.json()["detail"]


def test_sound_tags_do_not_count_against_script():
    assert checks.check_line("[pause] You did what?", "[pause] तुमने क्या किया?", "hi") == []


def test_llm_moves_on_when_a_model_times_out(monkeypatch):
    seen = []

    def fake_post(url, json, headers, timeout):
        seen.append(url.split("/models/")[1].split(":")[0])
        if "3.8" in url:
            raise httpx.ReadTimeout("slow", request=httpx.Request("POST", url))
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "{}"}]}}]},
                              request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake_post)
    monkeypatch.setenv("STRONG_MODELS", "gemini-3.8-flash,gemini-3.5-flash")
    usage = Usage()
    assert LLM(api_key="k").json("strong", "s", "p", usage, "redo") == {}
    assert seen == ["gemini-3.8-flash", "gemini-3.5-flash"]  # no second wait on the slow model
    assert usage.total()["calls"][0]["tried"] == 2
