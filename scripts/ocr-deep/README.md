# Deep OCR (Chrome Screen AI) — `scripts/ocr-deep/`

This directory hosts the **deep OCR** engine: a small Python server that drives
Chrome's built-in **Screen AI** OCR library (`chrome_screen_ai.dll`) through the
[`clv-locro`](https://github.com/sergiocorreia/clv-locro) wrapper, exposed to the
TypeScript MCP server over a JSONL protocol on a child process.

Screen AI is very fast and very accurate for plain-text extraction. The MCP
server uses it as the `chrome` OCR engine: when it is unavailable the caller
transparently falls back to the built-in **Windows OCR** engine (`windows`), so
nothing below is required for basic `ocr` tool functionality.

## Files

| File | Purpose |
| --- | --- |
| `server.py` | JSONL server (`capabilities` / `ocr` / `shutdown`), spawned lazily by `src/platform/ocr/deepOcrClient.ts` |
| `selftest.py` | End-to-end check: renders "Hello 42", OCRs it, prints one normalized JSON result to the protocol fd |
| `requirements.txt` | `clv-locro` + `Pillow` |

## Requirements

- **Windows** (the deep client refuses to spawn on other platforms).
- **Python 3.12 or newer.** `clv-locro` requires 3.12+.
- Chrome's **Screen AI component** on disk (see below), roughly 107 MB.

### The `python` footgun

On many Windows machines a bare `python` resolves to a Store shim or an old
installation (this host: `python` is **3.10**, too old for `clv-locro`), while
the `py` launcher resolves to the newest installed Python (this host: **3.14**).
The deep OCR client therefore defaults to:

- `py` on win32 (the Windows launcher — you can pin a version via
  `COMPUTER_USE_PYTHON`),
- `python3` everywhere else,
- **`COMPUTER_USE_PYTHON`** always wins when set.

If the resolved interpreter is older than 3.12 the server still answers, with a
framed `PYTHON_TOO_OLD` error reporting the exact version it found — the client
surfaces it and (by default) falls back to the Windows engine.

## Install

From the repository root:

```bat
py -3.14 -m venv .venv-ocr
.venv-ocr\Scripts\pip install -r scripts\ocr-deep\requirements.txt
```

(Any Python 3.12+ works — `py -3.14` matches the interpreter validated on this
host. `clv-locro` installs from its GitHub `master`.)

Then point the MCP server at the venv interpreter:

```bat
set COMPUTER_USE_PYTHON=D:\Projects\computer-use-mcp\.venv-ocr\Scripts\python.exe
```

Without this variable the client uses the bare `py` launcher, which only works
if its newest registered Python is 3.12+ **and** the requirements were installed
into that interpreter (not into a venv).

## Getting Chrome's Screen AI component

Two options:

1. **Use Chrome's component directly (zero extra download).** Open
   `chrome://components` in Chrome, find **Screen AI**, click *Check for update*.
   The DLL lands at
   `%LOCALAPPDATA%\Google\Chrome\User Data\screen_ai\<version>\chrome_screen_ai.dll`
   and `clv-locro` finds it automatically.

2. **Copy it out of Chrome (standalone).**

   ```bat
   .venv-ocr\Scripts\locro download
   ```

   This copies the library + models from Chrome's directory into
   `%LOCALAPPDATA%\locro\<version>\` so the wrapper works independently of the
   browser. (It requires that Chrome already downloaded the component once.)

## Verify the stack

```bat
.venv-ocr\Scripts\python.exe scripts\ocr-deep\selftest.py
```

The selftest renders **"Hello 42"** with Pillow, OCRs it, and prints one
normalized JSON result **to the protocol fd** (never stdout — see below). Exit
code `0` means the text round-tripped; the JSON includes the capability report
(`python`, `locro_version`, `screen_ai_dll`, `max_image_dimension`) and the
recognized lines with confidences.

## Fallback behaviour

`src/platform/ocr/engine.ts` (`recognizeOcr`) treats the deep engine as
opportunistic:

- **Engine unavailable** (`PYTHON_TOO_OLD`, `LOCRO_MISSING`,
  `SCREEN_AI_MISSING`, `OCR_INIT_FAILED`) or **transport failure** (spawn,
  timeout, crash) → retry once with the Windows engine and return the result
  with a `fallback_reason` (when the caller allows fallback).
- **Data errors** (`OCR_FAILED`, `INVALID_PARAMS`, malformed protocol) →
  surface the typed error; a silent fallback would hide a real bug.

With Python/`locro`/Screen AI missing entirely, the deep engine simply never
becomes available and every `ocr` call uses the Windows engine — the unit test
suite passes with fakes and the integration test reports itself as pending.

## Protocol notes (for maintainers)

- Requests arrive on **stdin** as JSONL: `{"id":1,"method":"ocr","params":{...}}`.
- Responses leave on a **duplicated stdout fd**: `os.dup(1)` is saved, `os.dup2(2, 1)`
  redirects native fd 1 to stderr, and the protocol writes ride the saved dup.
  Native chatter (glog/TFLite/Chromium logging, stray `print`s) therefore can
  never corrupt the protocol stream.
- `capabilities` initialises the Screen AI pipeline (DLL + model load, several
  seconds) — the TS client allows 120 s for this and 60 s per OCR call.
- `ocr` boxes arrive in **original-image pixels**: Screen AI internally resizes
  oversized images to `max_image_dimension` (e.g. 2048) and reports boxes in the
  resized page space; the server rescales every box by
  `orig_width / page.width`, `orig_height / page.height` before responding.
- Requests are processed strictly one at a time; Screen AI init/inference are
  additionally serialised with a `threading.Lock`.
