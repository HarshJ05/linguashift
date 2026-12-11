"""Gemini client: two tiers (a cheap model and a strong one), retries, fallback, token counts.

Set GOOGLE_API_KEY (or GEMINI_API_KEY). Free key: https://aistudio.google.com/apikey
"""
from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass, field

import httpx

URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
RETRYABLE = {429, 500, 502, 503, 504}

# USD per 1M tokens (input, output). Gemini API list prices, Dec 2026; override with env vars.
DEFAULT_PRICES = {
    "gemini-3.5-flash-lite": (0.30, 2.50),
    "gemini-3.5-flash": (0.75, 4.50),
    "gemini-3.8-flash": (1.50, 7.50),
}


class LLMError(RuntimeError):
    pass


def _env_list(name: str, default: str) -> list[str]:
    return [m.strip() for m in os.environ.get(name, default).split(",") if m.strip()]


def price(model: str) -> tuple[float, float]:
    env = os.environ.get("PRICE_" + re.sub(r"\W", "_", model).upper())
    if env:
        i, o = env.split(",")
        return float(i), float(o)
    return DEFAULT_PRICES.get(model, (1.50, 7.50))


@dataclass
class Usage:
    calls: list[dict] = field(default_factory=list)

    def add(self, stage: str, tier: str, model: str, tokens_in: int, tokens_out: int, ms: int = 0, tried: int = 1):
        pi, po = price(model)
        self.calls.append({"stage": stage, "tier": tier, "model": model, "in": tokens_in, "out": tokens_out,
                           "usd": round(tokens_in * pi / 1e6 + tokens_out * po / 1e6, 6), "ms": ms, "tried": tried})

    def total(self) -> dict:
        return {"in": sum(c["in"] for c in self.calls), "out": sum(c["out"] for c in self.calls),
                "usd": round(sum(c["usd"] for c in self.calls), 6), "calls": self.calls}


class LLM:
    def __init__(self, api_key: str | None = None, timeout: float = 20, retries: int = 1, backoff: float = 1.0,
                 budget: float = 50):
        self.api_key = api_key if api_key is not None else (
            os.environ.get("GOOGLE_API_KEY") or os.environ.get("GEMINI_API_KEY", ""))
        self.tiers = {
            "cheap": _env_list("CHEAP_MODELS", "gemini-3.5-flash-lite,gemini-3.5-flash"),
            "strong": _env_list("STRONG_MODELS", "gemini-3.5-flash,gemini-3.8-flash"),
        }
        # Vercel stops a request at 60 s: each call gets `timeout`, the whole request `budget`
        self.timeout, self.retries, self.backoff, self.budget = timeout, retries, backoff, budget
        self._no_thinking_cfg: set[str] = set()

    @property
    def ready(self) -> bool:
        return bool(self.api_key)

    def model_name(self, tier: str) -> str:
        return self.tiers[tier][0]

    def json(self, tier: str, system: str, prompt: str, usage: Usage, stage: str,
             temperature: float = 0.4, max_tokens: int = 8000) -> dict:
        if not self.api_key:
            raise LLMError("No Gemini API key on the server. Add GOOGLE_API_KEY to use LinguaShift.")
        errors = []
        started, tried = time.monotonic(), 0
        for model in self.tiers[tier]:
            attempt = 0
            while attempt <= self.retries:
                left = self.budget - (time.monotonic() - started)
                if left < 3:
                    raise LLMError("Gemini is too slow right now (" + "; ".join(errors[-3:]) + "). Try again in a minute.")
                cfg = {"temperature": temperature, "maxOutputTokens": max_tokens,
                       "responseMimeType": "application/json"}
                if model not in self._no_thinking_cfg:
                    cfg["thinkingConfig"] = {"thinkingLevel": "low"}  # these tasks need little reasoning
                body = {"systemInstruction": {"parts": [{"text": system}]},
                        "contents": [{"role": "user", "parts": [{"text": prompt}]}], "generationConfig": cfg}
                tried += 1
                try:
                    r = httpx.post(URL.format(model=model), json=body,
                                   headers={"x-goog-api-key": self.api_key}, timeout=min(self.timeout, left))
                    status = r.status_code
                except httpx.TimeoutException:
                    errors.append(f"{model}: timed out")
                    break  # a slow model stays slow: move to the next one instead of waiting again
                except httpx.HTTPError as e:
                    errors.append(f"{model}: network error ({type(e).__name__})")
                    status = 503
                else:
                    if status == 200:
                        data = r.json()
                        meta = data.get("usageMetadata", {})
                        usage.add(stage, tier, model, meta.get("promptTokenCount", 0),
                                  meta.get("candidatesTokenCount", 0) + meta.get("thoughtsTokenCount", 0),
                                  ms=round((time.monotonic() - started) * 1000), tried=tried)
                        return parse_json(_text(data))
                    if status == 400 and "thinking" in r.text.lower() and model not in self._no_thinking_cfg:
                        self._no_thinking_cfg.add(model)  # this model doesn't take the setting; retry without
                        continue
                    errors.append(f"{model}: HTTP {status}")
                    if status in (400, 401, 403):
                        raise LLMError(f"Gemini rejected the request ({status}). Check the API key.")
                if status == 404 or status not in RETRYABLE:
                    break
                if attempt < self.retries:
                    time.sleep(self.backoff * (2 ** attempt))
                attempt += 1
        raise LLMError("Gemini is busy right now (" + "; ".join(errors[-3:]) + "). Try again in a minute.")


def _text(data: dict) -> str:
    try:
        parts = data["candidates"][0]["content"]["parts"]
    except (KeyError, IndexError) as e:
        raise LLMError("The model returned no answer (it may have been blocked).") from e
    return "".join(p.get("text", "") for p in parts if not p.get("thought")).strip()


def parse_json(raw: str) -> dict:
    raw = re.sub(r"^```(?:json)?|```$", "", raw.strip(), flags=re.M).strip()
    try:
        return json.loads(raw)
    except json.JSONDecodeError as e:
        m = re.search(r"\{.*\}", raw, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
        raise LLMError("The model's answer was not valid JSON.") from e
