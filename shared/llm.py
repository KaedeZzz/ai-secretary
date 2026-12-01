"""Unified lightweight wrapper for Gemini API calls."""

from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import types

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

DEFAULT_MODEL = "gemini-3.5-flash-lite"


def get_model(model: str | None = None) -> str:
    """Resolve target Gemini model from argument, env var, or default."""
    return (model or os.getenv("GEMINI_MODEL") or DEFAULT_MODEL).strip()


def has_api_key() -> bool:
    """Return True if GEMINI_API_KEY is configured and non-empty."""
    return bool((os.getenv("GEMINI_API_KEY") or "").strip())


def generate_text(
    prompt: str,
    system_instruction: str | None = None,
    model: str | None = None,
    temperature: float = 0.2,
    max_output_tokens: int | None = None,
) -> str:
    """Generate text using the official google-genai SDK."""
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

    response = client.models.generate_content(
        model=get_model(model),
        contents=prompt,
        config=types.GenerateContentConfig(**config_kwargs),
    )
    return (response.text or "").strip()
