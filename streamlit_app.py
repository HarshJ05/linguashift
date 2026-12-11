"""Streamlit version of LinguaShift, for running everything locally in one command:

    pip install -r requirements.txt streamlit
    streamlit run streamlit_app.py

It uses the same pipeline as the web app (linguashift/pipeline.py). Put GOOGLE_API_KEY in a
.env file, in your environment, or in Streamlit secrets.
"""
from __future__ import annotations

import os
from pathlib import Path

import streamlit as st

from linguashift import pipeline, segments
from linguashift.checks import LANGS
from linguashift.llm import LLM, LLMError, Usage

try:  # Streamlit Cloud keeps keys in secrets
    os.environ.setdefault("GOOGLE_API_KEY", st.secrets["GOOGLE_API_KEY"])
except Exception:
    pass

st.set_page_config(page_title="LinguaShift", layout="wide")
st.title("LinguaShift")
st.caption("Localize a drama scene or .srt file into an Indian language. Every line is back-translated and scored; "
           "lines that fail are redone by the stronger model.")

samples = {p.name: p.read_text(encoding="utf-8") for p in sorted(Path("samples").glob("*.*"))}
left, right = st.columns([1, 2])
with left:
    pick = st.selectbox("Sample", ["(paste your own)"] + list(samples))
    text = st.text_area("Script or .srt", samples.get(pick, ""), height=260)
    up = st.file_uploader("…or open a file", type=["srt", "txt"])
    if up:
        text = up.read().decode("utf-8")
    source = st.selectbox("From", ["en", "hi"], format_func=lambda c: LANGS[c]["name"])
    target = st.radio("Into", [c for c in ("hi", "ta", "bn", "mr") if c != source],
                      format_func=lambda c: LANGS[c]["name"], horizontal=True)
    opts = {"adapt_culture": st.checkbox("Adapt cultural references", True),
            "adapt_names": st.checkbox("Give characters Indian names", False),
            "glossary": st.text_area("Glossary (optional)", height=70)}
    go = st.button("Localize scene", type="primary", use_container_width=True)

with right:
    if go:
        llm, usage = LLM(), Usage()
        try:
            kind, lines = segments.parse(text)
            with st.status("Localizing…") as status:
                loc = pipeline.localize(llm, lines, source, target, opts, usage)
                status.update(label="Back-translating and scoring…")
                pairs = [{"id": ln["id"], "source": ln["text"], "text": lo["text"], "start": ln["start"], "end": ln["end"]}
                         for ln, lo in zip(lines, loc)]
                rev = pipeline.review(llm, pairs, source, target, opts, usage)
                flagged = [{**p, **r, "speaker": ln["speaker"]} for p, r, ln in zip(pairs, rev, lines) if r["flagged"]]
                kept = {}
                if flagged:
                    status.update(label=f"Redoing {len(flagged)} hard lines with {llm.model_name('strong')}…")
                    for e in pipeline.escalate(llm, flagged, lines, source, target, opts, usage):
                        if e["kept"] == "strong":
                            kept[e["id"]] = e["candidate"]
                status.update(label="Done", state="complete")
        except (segments.InputError, LLMError) as e:
            st.error(str(e))
            st.stop()
        rows = []
        for ln, lo, r in zip(lines, loc, rev):
            final = kept.get(ln["id"], {**lo, **r})
            ln["final"] = final["text"]
            rows.append({"#": ln["id"], "Original": ln["text"], LANGS[target]["name"]: final["text"],
                         "Meaning": final["scores"]["meaning"], "Tone": final["scores"]["tone"],
                         "Fluency": final["scores"]["fluency"], "Model": final.get("model", lo["model"]),
                         "Needs a look": "yes" if final["flagged"] else ""})
        st.dataframe(rows, use_container_width=True, hide_index=True)
        cost = usage.total()["usd"]
        st.caption(f"{len(kept)} of {len(flagged)} flagged lines replaced by the stronger model · cost ${cost:.4f}")
        if kind == "srt":
            st.download_button("Download .srt", segments.to_srt(lines), file_name=f"scene.{target}.srt")
        st.download_button("Download script", segments.to_script(lines), file_name=f"scene.{target}.txt")
    else:
        st.info("Pick a sample or paste a scene, then press **Localize scene**.")
