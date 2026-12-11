# LinguaShift

Localize drama scripts and subtitles from English or Hindi into **Hindi, Tamil, Bengali and Marathi**, with a check on every line.

**Live:** https://linguashift-three.vercel.app

Word-for-word translation is where dubbed and subtitled shows go wrong. "Break a leg" turns into "टांग तोड़ दो", a joke about Thanksgiving means nothing to a viewer in Indore, and nobody can check 400 lines of Tamil they can't read. LinguaShift rewrites each line the way people actually speak, then checks its own work before a human has to.

## How it works

1. **Localize.** The cheap, fast model (Gemini 3.5 Flash-Lite) rewrites the whole scene in one call, so names, tone and who-calls-whom-what stay consistent. Idioms become natural target-language idioms, and with *Adapt cultural references* on, festivals, food and money become what an Indian viewer knows ($500 → ₹40,000, Thanksgiving dinner → Diwali puja). The model also leaves a short note on anything it adapted.
2. **Check.** Each line is translated back into the source language literally, so a reviewer who doesn't read Tamil can see what it really says. A judge model then scores **meaning, tone and fluency from 1 to 5** using the original, the localized line and the back-translation. Rule checks that need no AI run alongside it:
   - wrong script (Hindi output that came back in English)
   - numbers or `[sound tags]` lost
   - subtitles too fast to read: over 17 characters per second, counted the way a reader sees them, so Devanagari vowel signs don't count as extra letters
3. **Redo only the hard lines.** A line that scores below 4 on anything, or fails a rule, goes to the stronger model (Gemini 3.5 Flash, with 3.8 Flash as backup) together with the reviewer's note. The rewrite is checked again, and the version with the higher score is kept. Both versions stay visible.

Most lines pass on the first try, so only a few reach the expensive model. The page shows the cost of the run next to what it would have cost to send everything to the strong model.

Anything still flagged is highlighted for a human. You can edit any line, mark it as fine, or redo it yourself, then download a timed **.srt** or a script file.

## What's in the repo

| Path | What it does |
|---|---|
| `linguashift/pipeline.py` | The localize → review → escalate loop and all the prompts |
| `linguashift/checks.py` | Rule checks: script, numbers, tags, reading speed |
| `linguashift/segments.py` | Reads `.srt` files and `NAME: line` scripts, writes `.srt` back |
| `linguashift/llm.py` | Gemini client: cheap and strong tiers, retries, fallback models, token and cost tracking |
| `app.py` | FastAPI backend: `/api/parse`, `/api/localize`, `/api/review`, `/api/escalate`, `/api/export` |
| `static/` | The web page (plain HTML, CSS and JS) |
| `streamlit_app.py` | The same pipeline as a one-file Streamlit app |
| `eval/compare_models.py` | Cheap-only vs strong-only vs routed, on the sample scenes: score and cost |
| `samples/` | Three original scenes: an English script, an English .srt, a Hindi script |
| `tests/` | 26 tests, no API key needed (the model is replaced by a scripted fake) |

The pipeline runs as three separate requests, so each stays well inside a serverless time limit and the page can show progress. Nothing you paste is stored.

## Run it locally

```bash
pip install -r requirements.txt
cp .env.example .env        # paste a free key from https://aistudio.google.com/apikey
uvicorn app:app --reload    # http://127.0.0.1:8000
pytest -q                   # tests
```

Streamlit version: `pip install streamlit && streamlit run streamlit_app.py`

Model comparison: `python eval/compare_models.py` (or `--api https://linguashift-three.vercel.app` to run it against the live copy). It writes `eval/results.md`.

## Limits

- Up to 60 lines per run. Split an episode into scenes.
- The judge is itself a model. Scores are a fast first pass and don't replace a native reviewer, which is why flagged lines are highlighted rather than silently fixed.
- Prices in `linguashift/llm.py` are Gemini API list prices from December 2026. Set `PRICE_<MODEL>` to override them.
