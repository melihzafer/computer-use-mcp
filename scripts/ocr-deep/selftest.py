#!/usr/bin/env python3
"""Self-test for the deep OCR pipeline.

Generates a PIL image containing "Hello 42", OCRs it through the same
code path the JSONL server uses, and prints one normalized JSON result to
the PROTOCOL fd (the duplicated stdout fd). Nothing is ever written to
stdout: importing server.py has already redirected fd 1 to fd 2, so even
an accidental print would land on stderr.

Run inside a Python 3.12+ environment that has the requirements installed:

    py scripts/ocr-deep/selftest.py
    # or, from the recommended venv:
    .venv-ocr\\Scripts\\python.exe scripts/ocr-deep/selftest.py

Exit status 0 when the stack works and the text round-trips; 1 otherwise
(the JSON on the protocol fd carries the failure details).
"""
from __future__ import annotations

import base64
import io
import os
import sys

# Import server.py from this directory regardless of the caller's cwd.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import server  # noqa: E402  (import order: path shim must come first)

FONT_CANDIDATES = ("arialbd.ttf", "arial.ttf", "seguisb.ttf", "DejaVuSans.ttf")


def _load_font(size: int = 64):
    from PIL import ImageFont

    for name in FONT_CANDIDATES:
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    try:
        # Pillow >= 10.1 supports a scalable default font.
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def _build_hello_image():
    """White 640x200 canvas with a large black 'Hello 42'."""
    from PIL import Image, ImageDraw

    image = Image.new("RGB", (640, 200), "white")
    draw = ImageDraw.Draw(image)
    draw.text((40, 60), "Hello 42", fill="black", font=_load_font(64))
    return image


def main() -> int:
    result = {"selftest": "deep-ocr", "ok": False}
    try:
        caps = server.do_capabilities()
        result["capabilities"] = caps
        if not caps.get("available"):
            result["error"] = {
                "code": caps.get("reason") or "UNAVAILABLE",
                "message": caps.get("message"),
            }
            server.write_proto(result)
            return 1

        image = _build_hello_image()
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        png_b64 = base64.b64encode(buffer.getvalue()).decode("ascii")

        ocr = server.do_ocr({"png_base64": png_b64})
        result["ocr"] = {
            key: ocr[key]
            for key in (
                "text", "language_used", "lines", "page_width", "page_height",
                "orig_width", "orig_height",
            )
        }

        normalized = " ".join((ocr.get("text") or "").split()).lower()
        result["ok"] = "hello" in normalized and "42" in normalized
        if not result["ok"]:
            result["error"] = {
                "code": "OCR_MISMATCH",
                "message": "expected 'Hello 42' in the OCR text, got "
                           + repr(ocr.get("text")),
            }
    except server.DeepServerError as exc:
        result["error"] = {"code": exc.code, "message": exc.message}
    except Exception as exc:  # framed like the server would frame it
        result["error"] = {"code": "INTERNAL", "message": str(exc)}

    server.write_proto(result)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
