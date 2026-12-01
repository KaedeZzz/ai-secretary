"""Unified notification channels (secrets read exclusively from env)."""

from __future__ import annotations

import html
import os
import re
import smtplib
import ssl
from email.message import EmailMessage
from pathlib import Path

from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent
load_dotenv(REPO_ROOT / ".env")

_LINK_RE = re.compile(r"\[([^\]]+)\]\((https?://[^\s)]+)\)")
_BOLD_RE = re.compile(r"\*\*(.+?)\*\*")


def _format_inline(escaped_text: str) -> str:
    """Format inline markdown links and bold text on already-escaped text."""
    formatted = _LINK_RE.sub(
        r'<a href="\2" target="_blank" rel="noopener noreferrer" '
        r'style="color:#1a73e8;text-decoration:none;">\1</a>',
        escaped_text,
    )
    formatted = _BOLD_RE.sub(r"<strong>\1</strong>", formatted)
    return formatted


def markdown_to_html(md_text: str) -> str:
    """Convert simple briefing Markdown to clean, email-safe HTML."""
    escaped = html.escape(md_text, quote=True)
    lines = escaped.splitlines()
    blocks: list[str] = []
    in_list = False

    def close_list() -> None:
        nonlocal in_list
        if in_list:
            blocks.append("</ul>")
            in_list = False

    for raw_line in lines:
        line = raw_line.strip()
        if not line:
            close_list()
            continue
        if line == "---":
            close_list()
            blocks.append(
                '<hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0;">'
            )
            continue
        if line.startswith("### "):
            close_list()
            title = _format_inline(line[4:].strip())
            blocks.append(
                f'<h3 style="margin:18px 0 8px;font-size:16px;color:#111827;">{title}</h3>'
            )
            continue
        if line.startswith("## "):
            close_list()
            title = _format_inline(line[3:].strip())
            blocks.append(
                f'<h2 style="margin:0 0 12px;font-size:19px;color:#0f172a;'
                f'border-bottom:1px solid #e5e7eb;padding-bottom:8px;">{title}</h2>'
            )
            continue
        if line.startswith("- ") or line.startswith("* "):
            if not in_list:
                blocks.append('<ul style="margin:6px 0 12px;padding-left:20px;">')
                in_list = True
            item = _format_inline(line[2:].strip())
            blocks.append(f'<li style="margin:4px 0;line-height:1.6;">{item}</li>')
            continue

        close_list()
        blocks.append(
            f'<p style="margin:6px 0;line-height:1.6;">{_format_inline(line)}</p>'
        )

    close_list()
    body = "\n".join(blocks)
    return (
        "<!DOCTYPE html><html><body style=\"margin:0;padding:16px;background:#f8fafc;"
        "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC',"
        "'Microsoft YaHei',sans-serif;color:#1f2937;font-size:14px;\">"
        "<div style=\"max-width:680px;margin:0 auto;background:#ffffff;padding:24px;"
        "border-radius:10px;border:1px solid #e5e7eb;\">"
        f"{body}"
        "</div></body></html>"
    )


def build_gmail_message(
    subject: str,
    markdown_body: str,
    sender: str,
    recipient: str,
) -> EmailMessage:
    """Build a multipart plain-text + HTML email message."""
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = sender
    msg["To"] = recipient
    msg.set_content(markdown_body)
    msg.add_alternative(markdown_to_html(markdown_body), subtype="html")
    return msg


def send_gmail(subject: str, markdown_body: str) -> None:
    """Send an email via Gmail SMTP_SSL using an App Password."""
    sender = (os.getenv("GMAIL_USER") or "").strip()
    password = (os.getenv("GMAIL_APP_PASSWORD") or "").replace(" ", "").strip()
    recipient = (os.getenv("GMAIL_TO") or sender).strip()

    if not sender or not password:
        raise RuntimeError(
            "GMAIL_USER and GMAIL_APP_PASSWORD must be set in .env or environment variables."
        )

    msg = build_gmail_message(subject, markdown_body, sender, recipient)
    context = ssl.create_default_context()
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, context=context, timeout=30) as server:
        server.login(sender, password)
        server.send_message(msg)


def send_notification(channel: str, subject: str, markdown_body: str) -> None:
    """Dispatch a notification to the configured channel."""
    normalized = channel.strip().lower()
    if normalized == "gmail":
        send_gmail(subject, markdown_body)
        return
    raise ValueError(f"Unsupported notification channel: {channel}")
