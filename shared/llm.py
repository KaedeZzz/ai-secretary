"""Unified lightweight wrapper for Gemini API calls with retry and model fallback."""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import types

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

DEFAULT_MODEL = "gemini-3.5-flash-lite"
DEFAULT_FALLBACK_MODELS = ("gemini-2.5-flash-lite", "gemini-2.5-flash")
_RETRY_BACKOFF_SECONDS = (3.0, 8.0)
_RETRYABLE_STATUS_CODES = {429, 500, 502, 503, 504}
_RETRYABLE_MARKERS = (
    "503",
    "429",
    "500",
    "502",
    "504",
    "unavailable",
    "high demand",
    "overloaded",
    "resource_exhausted",
    "rate limit",
    "deadline_exceeded",
    "timed out",
    "timeout",
    "connection reset",
    "unexpected_eof_while_reading",
)


def get_model(model: str | None = None) -> str:
    """Resolve target Gemini model from argument, env var, or default."""
    return (model or os.getenv("GEMINI_MODEL") or DEFAULT_MODEL).strip()


def get_fallback_models(primary_model: str) -> list[str]:
    """Resolve ordered fallback models when the primary model is unavailable."""
    raw = os.getenv("GEMINI_FALLBACK_MODELS")
    if raw is None:
        candidates = list(DEFAULT_FALLBACK_MODELS)
    else:
        cleaned = raw.strip()
        if not cleaned or cleaned.lower() in {"none", "off", "false"}:
            candidates = []
        else:
            candidates = [m.strip() for m in cleaned.split(",") if m.strip()]

    ordered: list[str] = []
    for m in candidates:
        if m and m != primary_model and m not in ordered:
            ordered.append(m)
    return ordered


def has_api_key() -> bool:
    """Return True if GEMINI_API_KEY is configured and non-empty."""
    return bool((os.getenv("GEMINI_API_KEY") or "").strip())


def _is_retryable_error(exc: Exception) -> bool:
    """Return True for transient server/rate-limit/network errors worth retrying."""
    code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if isinstance(code, int) and code in _RETRYABLE_STATUS_CODES:
        return True
    msg = str(exc).lower()
    return any(marker in msg for marker in _RETRYABLE_MARKERS)


def _is_model_not_found(exc: Exception) -> bool:
    code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if code == 404:
        return True
    msg = str(exc).lower()
    return "404" in msg and "not found" in msg


def generate_text(
    prompt: str,
    system_instruction: str | None = None,
    model: str | None = None,
    temperature: float = 0.2,
    max_output_tokens: int | None = None,
) -> str:
    """Generate text using the official google-genai SDK with retry + fallback."""
    api_key = (os.getenv("GEMINI_API_KEY") or "").strip()
    if not api_key:
        raise RuntimeError(
            "GEMINI_API_KEY is not set. Configure it in .env or environment variables."
        )

    client = genai.Client(api_key=api_key)
    config_kwargs: dict = {"temperature": temperature}
    if system_instruction:
        config_kwargs["system_instruction"] = system_instruction
    if max_output_tokens is not None:
        config_kwargs["max_output_tokens"] = max_output_tokens
    gen_config = types.GenerateContentConfig(**config_kwargs)

    primary = get_model(model)
    model_chain = [primary, *get_fallback_models(primary)]
    max_attempts = len(_RETRY_BACKOFF_SECONDS) + 1
    last_exc: Exception | None = None

    for idx, target_model in enumerate(model_chain):
        for attempt in range(1, max_attempts + 1):
            try:
                response = client.models.generate_content(
                    model=target_model,
                    contents=prompt,
                    config=gen_config,
                )
                if idx > 0:
                    print(
                        f"[INFO] Gemini fallback model '{target_model}' succeeded after '{primary}' was unavailable.",
                        file=sys.stderr,
                    )
                return (response.text or "").strip()
            except Exception as exc:
                last_exc = exc
                if _is_model_not_found(exc) and idx + 1 < len(model_chain):
                    print(
                        f"[WARN] Gemini model '{target_model}' returned 404; trying fallback '{model_chain[idx + 1]}'.",
                        file=sys.stderr,
                    )
                    break

                if not _is_retryable_error(exc):
                    raise

                if attempt < max_attempts:
                    delay = _RETRY_BACKOFF_SECONDS[attempt - 1]
                    print(
                        f"[WARN] Gemini '{target_model}' attempt {attempt}/{max_attempts} failed ({exc}); "
                        f"retrying in {delay:.0f}s...",
                        file=sys.stderr,
                    )
                    time.sleep(delay)
                elif idx + 1 < len(model_chain):
                    print(
                        f"[WARN] Gemini '{target_model}' exhausted {max_attempts} attempts ({exc}); "
                        f"falling back to '{model_chain[idx + 1]}'.",
                        file=sys.stderr,
                    )

    assert last_exc is not None
    raise last_exc
