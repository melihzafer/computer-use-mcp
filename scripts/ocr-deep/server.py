#!/usr/bin/env python3
"""Deep OCR server: Chrome's Screen AI engine (chrome_screen_ai.dll) exposed
to the computer-use-mcp TypeScript client over a JSONL protocol.

Protocol (mirrors the native Windows sidecar):

    stdin       {"id": <int>, "method": "capabilities" | "ocr" | "shutdown",
                 "params": {...}}
    protocol fd {"id": <int>, "ok": true, "result": {...}}
               | {"id": <int>, "ok": false,
                  "error": {"code": "...", "message": "..."}}

The protocol rides a DUPLICATED stdout fd. Native fd 1 is redirected to fd 2
(stderr) first, so anything the Python runtime, Pillow or the Screen AI DLL
writes to stdout lands on stderr -- it can never corrupt the protocol stream.

Requests are read from stdin with asyncio (blocking readline runs in a worker
thread); Screen AI initialisation and inference are serialised with a single
threading.Lock because the native DLL is not proven thread-safe. The ScreenAI
instance is a lazy singleton (light_mode=False).

Error codes (always framed, the loop never crashes):

    PYTHON_TOO_OLD    interpreter older than Python 3.12 (clv-locro's floor)
    LOCRO_MISSING     the clv-locro wrapper (or Pillow) is not importable
    SCREEN_AI_MISSING Chrome's Screen AI component was not found on disk
    OCR_INIT_FAILED   the Screen AI pipeline failed to initialise
    OCR_FAILED        inference raised
    INVALID_PARAMS    malformed request parameters
    INTERNAL          unexpected server-side failure

NOTE: this file deliberately parses on Python 3.10 so that it can ANSWER with
a framed PYTHON_TOO_OLD error instead of dying with a SyntaxError when pointed
at an old interpreter.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import glob
import io
import json
import os
import platform
import sys
import threading

MIN_PYTHON = (3, 12)

CODE_PYTHON_TOO_OLD = "PYTHON_TOO_OLD"
CODE_LOCRO_MISSING = "LOCRO_MISSING"
CODE_SCREEN_AI_MISSING = "SCREEN_AI_MISSING"
CODE_OCR_INIT_FAILED = "OCR_INIT_FAILED"
CODE_OCR_FAILED = "OCR_FAILED"
CODE_INVALID_PARAMS = "INVALID_PARAMS"
CODE_INTERNAL = "INTERNAL"

# ---------------------------------------------------------------------------
# Protocol stream: duplicated stdout fd while fd 1 points at fd 2
# ---------------------------------------------------------------------------


def _open_protocol_stream():
    """Redirect fd 1 -> fd 2 and hand back a line-buffered writer for a saved
    dup of the ORIGINAL fd 1. Native chatter aimed at stdout therefore ends up
    on stderr, while the protocol keeps the pristine pipe to the TS client."""
    saved = os.dup(1)
    os.dup2(2, 1)
    return os.fdopen(saved, "w", buffering=1, encoding="utf-8")


_PROTO = _open_protocol_stream()


def write_proto(payload: dict) -> None:
    """Serialise one protocol message to the duplicated stdout fd."""
    _PROTO.write(json.dumps(payload, ensure_ascii=False))
    _PROTO.write("\n")


class DeepServerError(Exception):
    """A framed, code-carrying failure."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _send_ok(rid: int, result: dict) -> None:
    write_proto({"id": rid, "ok": True, "result": result})


def _send_error(rid: int, code: str, message: str) -> None:
    write_proto({"id": rid, "ok": False, "error": {"code": code, "message": message}})


# ---------------------------------------------------------------------------
# Screen AI singleton (lazy; init + inference serialised by one lock)
# ---------------------------------------------------------------------------

_AI = None
_AI_LOCK = threading.Lock()


def _get_screen_ai():
    """Create the ScreenAI singleton on first use. The caller MUST hold
    _AI_LOCK. Imports locro lazily so a missing wrapper is a framed error
    rather than an import-time crash."""
    global _AI
    if _AI is None:
        from locro import ScreenAI  # lazy: LOCRO_MISSING is framed, not fatal

        _AI = ScreenAI(light_mode=False)
    return _AI


def _require_screen_ai():
    """ScreenAI init under the lock; every failure is framed."""
    try:
        with _AI_LOCK:
            return _get_screen_ai()
    except ImportError as exc:
        raise DeepServerError(
            CODE_LOCRO_MISSING,
            "clv-locro is not importable: {}. Install it with "
            "'pip install -r scripts/ocr-deep/requirements.txt' into a "
            "Python 3.12+ environment.".format(exc),
        )
    except FileNotFoundError as exc:
        raise DeepServerError(
            CODE_SCREEN_AI_MISSING,
            "Chrome's Screen AI component was not found: {}. Open Chrome at "
            "chrome://components, find 'Screen AI' and click 'Check for "
            "update', or run 'locro download'.".format(exc),
        )
    except RuntimeError as exc:
        raise DeepServerError(
            CODE_OCR_INIT_FAILED,
            "The Screen AI pipeline failed to initialise: {}".format(exc),
        )


def _find_chrome_screen_ai_dll():
    """Best-effort detection of chrome_screen_ai.dll: Chrome's component
    directory first, then the 'locro download' copy. None when absent."""
    localappdata = os.environ.get("LOCALAPPDATA")
    if not localappdata:
        return None
    patterns = [
        os.path.join(
            localappdata, "Google", "Chrome", "User Data", "screen_ai", "*",
            "chrome_screen_ai.dll",
        ),
        os.path.join(localappdata, "locro", "*", "chrome_screen_ai.dll"),
    ]
    for pattern in patterns:
        matches = sorted(glob.glob(pattern), reverse=True)
        if matches:
            return matches[0]
    return None


def _locro_version():
    try:
        from importlib import metadata

        return metadata.version("locro")
    except Exception:
        module = sys.modules.get("locro")
        return getattr(module, "__version__", None)


def _python_too_old_message():
    return (
        "Python {} is too old: the deep OCR engine (clv-locro) requires "
        "Python 3.12+. Point COMPUTER_USE_PYTHON at a Python 3.12+ "
        "interpreter, e.g. the .venv-ocr virtual environment described in "
        "scripts/ocr-deep/README.md.".format(platform.python_version())
    )


# ---------------------------------------------------------------------------
# Method: capabilities
# ---------------------------------------------------------------------------


def do_capabilities():
    """Report the deep stack without touching an image. Initialising ScreenAI
    is expensive (DLL + model load, seconds), which is exactly why the TS
    client's init deadline is generous."""
    caps = {
        "available": False,
        "python": platform.python_version(),
        "python_version_info": list(sys.version_info[:3]),
        "locro_version": None,
        "screen_ai_dll": None,
        "max_image_dimension": None,
        "reason": None,
        "message": None,
    }

    if sys.version_info[:2] < MIN_PYTHON:
        caps["reason"] = CODE_PYTHON_TOO_OLD
        caps["message"] = _python_too_old_message()
        return caps

    try:
        import locro  # noqa: F401 -- presence probe only
    except Exception as exc:
        caps["reason"] = CODE_LOCRO_MISSING
        caps["message"] = (
            "clv-locro is not installed: {}. Install it with 'pip install "
            "-r scripts/ocr-deep/requirements.txt'.".format(exc)
        )
        return caps

    caps["locro_version"] = _locro_version()

    try:
        ai = _require_screen_ai()
    except DeepServerError as exc:
        caps["reason"] = exc.code
        caps["message"] = exc.message
        return caps

    caps["screen_ai_dll"] = _find_chrome_screen_ai_dll()
    caps["max_image_dimension"] = int(ai.max_image_dimension)
    caps["available"] = True
    return caps


# ---------------------------------------------------------------------------
# Method: ocr
# ---------------------------------------------------------------------------


def _rescale_box(box, sx: float, sy: float):
    """Rescale one bounding box into original-image pixels, rounded to int.
    None boxes stay None (the caller falls back to the word union)."""
    if box is None:
        return None
    return {
        "x": int(round(box.x * sx)),
        "y": int(round(box.y * sy)),
        "width": int(round(box.width * sx)),
        "height": int(round(box.height * sy)),
    }


def _union_boxes(words):
    """Union of already-rescaled word boxes; zeros when there are none."""
    if not words:
        return {"x": 0, "y": 0, "width": 0, "height": 0}
    x0 = min(word["x"] for word in words)
    y0 = min(word["y"] for word in words)
    x1 = max(word["x"] + word["width"] for word in words)
    y1 = max(word["y"] + word["height"] for word in words)
    return {"x": x0, "y": y0, "width": x1 - x0, "height": y1 - y0}


def _word_out(word, sx: float, sy: float):
    scaled = _rescale_box(word.bounding_box, sx, sy)
    confidence = word.confidence
    return {
        "text": word.text,
        "x": scaled["x"] if scaled else 0,
        "y": scaled["y"] if scaled else 0,
        "width": scaled["width"] if scaled else 0,
        "height": scaled["height"] if scaled else 0,
        "confidence": float(confidence) if confidence is not None else None,
    }


def _line_out(line, sx: float, sy: float):
    words = [_word_out(word, sx, sy) for word in line.words]
    scaled = _rescale_box(line.bounding_box, sx, sy)
    if scaled is None:
        scaled = _union_boxes(words)
    confidences = [
        word["confidence"] for word in words if word["confidence"] is not None
    ]
    line_confidence = (
        sum(confidences) / len(confidences) if confidences else None
    )
    return {
        "text": line.text,
        "x": scaled["x"],
        "y": scaled["y"],
        "width": scaled["width"],
        "height": scaled["height"],
        "confidence": line_confidence,
        "words": words,
    }


def do_ocr(params: dict):
    """OCR one base64 PNG. Screen AI resizes oversized images to its maximum
    dimension and reports boxes in the RESIZED page space; every box here is
    rescaled back into original-image pixels before it leaves the server."""
    if sys.version_info[:2] < MIN_PYTHON:
        raise DeepServerError(CODE_PYTHON_TOO_OLD, _python_too_old_message())

    png_b64 = params.get("png_base64")
    if not isinstance(png_b64, str) or png_b64 == "":
        raise DeepServerError(
            CODE_INVALID_PARAMS, "ocr requires a non-empty 'png_base64' string."
        )

    language = params.get("language")
    if language is not None and not isinstance(language, str):
        raise DeepServerError(
            CODE_INVALID_PARAMS, "'language' must be a string when present."
        )
    # Chrome's Screen AI model is multilingual; 'language' is accepted for API
    # symmetry and reported as language_used=null (the engine picks none).

    # Probe the deep stack BEFORE decoding the image so a machine without the
    # requirements reports LOCRO_MISSING with the same message capabilities
    # produces (Pillow is a clv-locro dependency and is framed the same way).
    try:
        from locro import ScreenAI  # noqa: F401 -- presence probe only
    except Exception as exc:
        raise DeepServerError(
            CODE_LOCRO_MISSING,
            "clv-locro is not installed: {}. Install it with 'pip install "
            "-r scripts/ocr-deep/requirements.txt'.".format(exc),
        )

    try:
        from PIL import Image
    except Exception as exc:
        raise DeepServerError(
            CODE_LOCRO_MISSING, "Pillow is not importable: {}".format(exc)
        )

    try:
        raw = base64.b64decode(png_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise DeepServerError(
            CODE_INVALID_PARAMS, "'png_base64' is not valid base64: {}".format(exc)
        )
    if not raw:
        raise DeepServerError(
            CODE_INVALID_PARAMS, "'png_base64' decoded to zero bytes."
        )

    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
    except Exception as exc:
        raise DeepServerError(
            CODE_INVALID_PARAMS,
            "The decoded payload is not a readable image: {}".format(exc),
        )

    orig_width, orig_height = image.size

    try:
        # One lock hold serialises init AND inference.
        with _AI_LOCK:
            ai = _get_screen_ai()
            page = ai.ocr_pil_image(image)
    except DeepServerError:
        raise
    except FileNotFoundError as exc:
        raise DeepServerError(
            CODE_SCREEN_AI_MISSING,
            "Chrome's Screen AI component was not found: {}. Open Chrome at "
            "chrome://components, find 'Screen AI' and click 'Check for "
            "update', or run 'locro download'.".format(exc),
        )
    except RuntimeError as exc:
        raise DeepServerError(
            CODE_OCR_INIT_FAILED,
            "The Screen AI pipeline failed to initialise: {}".format(exc),
        )
    except Exception as exc:  # DLL / protobuf failures
        raise DeepServerError(
            CODE_OCR_FAILED, "screen-ai OCR failed: {}".format(exc)
        )

    page_width = page.width or 0
    page_height = page.height or 0
    sx = (orig_width / page_width) if page_width > 0 else 1.0
    sy = (orig_height / page_height) if page_height > 0 else 1.0

    lines = []
    for block in page.blocks:
        for line in block.lines:
            lines.append(_line_out(line, sx, sy))

    return {
        "text": page.text,
        "language_used": None,
        "lines": lines,
        "page_width": int(page_width) if page_width else None,
        "page_height": int(page_height) if page_height else None,
        "orig_width": int(orig_width),
        "orig_height": int(orig_height),
    }


# ---------------------------------------------------------------------------
# Request loop
# ---------------------------------------------------------------------------


def _snippet(value, limit: int = 200) -> str:
    text = repr(value)
    return text if len(text) <= limit else text[: limit - 3] + "..."


def _handle_request(request) -> str | None:
    """Serve one request synchronously. Returns "shutdown" when the loop
    should exit; any exception is framed, the loop never crashes."""
    if not isinstance(request, dict):
        print(
            "deep-ocr: dropping non-object request: " + _snippet(request),
            file=sys.stderr,
        )
        return None

    rid = request.get("id")
    if not isinstance(rid, int) or isinstance(rid, bool):
        print(
            "deep-ocr: dropping request without integer id: " + _snippet(request),
            file=sys.stderr,
        )
        return None

    method = request.get("method")
    params = request.get("params")
    if not isinstance(params, dict):
        params = {}

    try:
        if method == "capabilities":
            _send_ok(rid, do_capabilities())
        elif method == "ocr":
            _send_ok(rid, do_ocr(params))
        elif method == "shutdown":
            _send_ok(rid, {"stopped": True})
            return "shutdown"
        else:
            _send_error(rid, CODE_INVALID_PARAMS, "unknown method " + repr(method))
    except DeepServerError as exc:
        _send_error(rid, exc.code, exc.message)
    except Exception as exc:
        _send_error(
            rid,
            CODE_INTERNAL,
            "unexpected failure in {}: {}".format(method, exc),
        )
    return None


async def _serve() -> None:
    """Read JSONL requests from stdin; blocking reads and handlers run in
    worker threads so the loop itself never blocks the event loop."""
    stdin = sys.stdin.buffer
    while True:
        raw = await asyncio.to_thread(stdin.readline)
        if not raw:
            break  # EOF: the parent closed our stdin
        text = raw.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        try:
            request = json.loads(text)
        except ValueError:
            print(
                "deep-ocr: unparseable request line: " + _snippet(text),
                file=sys.stderr,
            )
            continue
        outcome = await asyncio.to_thread(_handle_request, request)
        if outcome == "shutdown":
            break


def main() -> int:
    try:
        asyncio.run(_serve())
    except KeyboardInterrupt:
        pass
    finally:
        try:
            _PROTO.flush()
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
