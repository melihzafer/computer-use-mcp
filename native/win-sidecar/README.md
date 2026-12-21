# win-sidecar — native Windows sidecar (M4.1 / WS4.1, M5a UIA+OCR, M5b UIA act)

`sidecar.exe` is a small native Windows helper for the computer-use MCP
server. The host spawns it lazily and talks NDJSON over stdin/stdout:

- one JSON object per line, flushed line by line;
- stdout is protocol only; stderr carries a few diagnostics (e.g. the DPI
  awareness mode achieved at startup);
- the process exits with code 0 when stdin closes.

It gives the host per-monitor-DPI-aware display enumeration, screen capture
(PNG/base64), SendInput mouse+keyboard, window list/focus/close, global
hotkeys with push events, UI Automation tree snapshots / waitFor / focused
element plus UIA act calls (invoke / setValue / getProperty / focus), and
Windows OCR — the things that are slow or unreliable from the
Node layer. Deliberately dependency-free: built with the **in-box .NET
Framework C# 5 compiler**, strict C# 5, x64 only, no SDK/MSBuild/NuGet.

## Files

| file          | role                                                                 |
| ------------- | -------------------------------------------------------------------- |
| `Program.cs`  | entry point: stdin loop, method dispatch, `ping`                     |
| `Rpc.cs`      | NDJSON parse/serialize, param accessors, thread-safe stdout          |
| `Dpi.cs`      | DPI-awareness init + per-monitor DPI lookup                          |
| `Displays.cs` | `EnumDisplayMonitors` + virtual-screen helpers                       |
| `Capture.cs`  | `BitBlt` (`CAPTUREBLT\|SRCCOPY`) → PNG base64                        |
| `Input.cs`    | `SendInput` mouse/keyboard + shared virtual-key table                |
| `Windows.cs`  | `EnumWindows`, focus, `PostMessage(WM_CLOSE)`                        |
| `Hotkey.cs`   | `RegisterHotKey` on a message-loop thread + hotkey events           |
| `Uia.cs`      | UIA snapshots / waitFor / focused + act (invoke/setValue/getProperty/focus) on timed MTA workers |
| `Ocr.cs`      | `Windows.Media.Ocr` over a base64 PNG, engines cached per language  |
| `build.ps1`   | the build script                                                      |

## Build

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native/win-sidecar/build.ps1
```

Which runs, from `native/win-sidecar`:

```
%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /langversion:5 /platform:x64 /target:exe /out:sidecar.exe /r:System.Web.Extensions.dll /r:System.Drawing.dll /r:System.Core.dll /r:%WINDIR%\Microsoft.NET\assembly\GAC_MSIL\UIAutomationClient\v4.0_4.0.0.0__31bf3856ad364e35\UIAutomationClient.dll /r:...\GAC_MSIL\UIAutomationTypes\v4.0_4.0.0.0__31bf3856ad364e35\UIAutomationTypes.dll /r:...\GAC_MSIL\WindowsBase\v4.0_4.0.0.0__31bf3856ad364e35\WindowsBase.dll /r:...\GAC_MSIL\System.Runtime.WindowsRuntime\v4.0_4.0.0.0__b77a5c561934e089\System.Runtime.WindowsRuntime.dll /r:%WINDIR%\System32\WinMetadata\Windows.Foundation.winmd /r:...\WinMetadata\Windows.Globalization.winmd /r:...\WinMetadata\Windows.Graphics.winmd /r:...\WinMetadata\Windows.Media.winmd /r:...\WinMetadata\Windows.Storage.winmd /r:"...\Reference Assemblies\Microsoft\Framework\.NETFramework\v4.8\Facades\System.Runtime.dll" *.cs
```

The script resolves the GAC assemblies and winmds by wildcard (`v4.0_*`
covers any public-key token; the facade falls back to older targeting-pack
versions) and prints the exact command it runs. The `...` above are just the
unabridged parent paths. One benign warning (CS1701, the winmds' System.Runtime
reference unifying with the facade) is expected on every build.

The script fails with the compiler exit code on any error and produces
`sidecar.exe` next to the sources, then installs a copy at
`<repo>/dist/native/win-sidecar/sidecar.exe` — the path the compiled
client resolves first and the only one a published package ships (a
failed install fails the build). Requires the inbox .NET Framework 4.x
compiler (present on every supported Windows install). `WindowsBase` carries
`System.Windows.Rect` (UIA `BoundingRectangle`); the winmds are the OS copies
under `%WINDIR%\System32\WinMetadata`, and `System.Runtime.WindowsRuntime.dll`
supplies the WinRT projection. Note for M5a hosts: the AsTask-based
`System.Runtime.WindowsRuntime` extensions do **not** bind against per-namespace
winmd references (they unify with the aggregate `Windows` contract), so
`Ocr.cs` blocks on WinRT async via the `Completed` event instead.

## Protocol

Request (one per line):

```json
{"id":1,"method":"displays","params":{}}
```

Response — always one line, in order, with the request's `id` echoed:

```json
{"id":1,"ok":true,"result":...}
{"id":1,"ok":false,"error":{"code":"INVALID_PARAMS","message":"..."}}
```

Asynchronous event lines can appear between responses (written from the
hotkey thread; stdout writes are lock-serialized):

```json
{"event":"hotkey","id":3}
```

All output is pure ASCII: non-ASCII characters in titles etc. are JSON-escaped
(`\uXXXX`), so pipe decoding never depends on the console code page.

### Methods

| method             | params                                   | result                                                    |
| ------------------ | ---------------------------------------- | --------------------------------------------------------- |
| `ping`             | —                                        | `{pong:true,pid,version}`                                  |
| `displays`         | —                                        | `[{id,name,x,y,width,height,scale,primary}]`              |
| `capture`          | `displayId?`, `region?`                  | `{width,height,origin:{x,y},scale,displayId,pngBase64}`   |
| `move`             | `x`,`y`                                  | echo of the target point                                   |
| `click`            | `button`, `double?`                      | echo                                                       |
| `down` / `up`      | `button`                                 | echo                                                       |
| `scroll`           | `dx?`, `dy?`                             | echo                                                       |
| `type`             | `text`                                   | `{chars}`                                                  |
| `key`              | `key`, action: `press\|down\|up`         | echo                                                       |
| `windows.list`     | —                                        | `[{hwnd,title,pid,exe}]`                                   |
| `windows.focus`    | `hwnd`                                   | `{hwnd,focused:true}`                                      |
| `windows.close`    | `hwnd`                                   | `{hwnd,posted:true}`                                       |
| `windows.minimize` | `hwnd`                                   | `{hwnd,minimized}` (ShowWindow SW_MINIMIZE)                |
| `windows.restore`  | `hwnd`                                   | `{hwnd,restored}` (ShowWindow SW_RESTORE, no focus change) |
| `windowAtPoint`    | `x`,`y`                                  | `{found,hwnd,title,pid,exe}`                               |
| `hotkey.register`  | `modifiers`, `key`                       | `{id}`                                                     |
| `hotkey.unregister`| `id`                                     | `{id,unregistered:true}`                                   |
| `uia.snapshot`     | `hwnd?`, `maxElements?`, `controlTypes?`, `query?`, `timeoutMs?` | `{root,elements,count,matched,truncated,elapsedMs}` |
| `uia.waitFor`      | `query`, `timeoutMs?`, `hwnd?`          | `{found,matchName,hwnd}`                                   |
| `uia.focused`      | `timeoutMs?`                             | `{found,element}`                                          |
| `uia.invoke`       | `runtimeId`, `pattern`, `expand?`, `timeoutMs?` | `{invoked:true,pattern,expand?}`                    |
| `uia.setValue`     | `runtimeId`, `value`, `timeoutMs?`      | `{value}` (read back)                                      |
| `uia.getProperty`  | `runtimeId`, `property`, `timeoutMs?`   | `{property,value}`                                         |
| `uia.focus`        | `runtimeId`, `timeoutMs?`                | `{runtimeId}` of the focused element                       |
| `ocr.recognize`    | `pngBase64`, `language?`, `timeoutMs?`   | `{text,language_used,available_languages,lines}`           |

Notes per method:

- **`ping`** → `{"pong":true,"pid":12345,"version":"0.1.0"}`.
- **`displays`** — `id` is the `HMONITOR` value (stable while the monitor
  configuration is unchanged); use it as `displayId`. `name` is the Win32
  device name (`\\.\DISPLAY1`), `scale` is `dpi/96`.
- **`capture`** — without `displayId` the primary display is used. `region`
  is `{x,y,width,height}` in **absolute virtual-screen pixels** and is
  clipped to the display; `origin` reports the top-left of the region that
  was actually captured. Captures include layered windows (`CAPTUREBLT`).
- **`move`** — absolute virtual-screen pixels; secondary monitors with
  negative origins are supported (`MOUSEEVENTF_VIRTUALDESK`).
- **`click`** — `button` is `left`/`right`/`middle`; `"double":true` sends
  two down/up pairs.
- **`scroll`** — wheel semantics follow Win32: `dy` positive scrolls up,
  `dx` positive scrolls right; 120 per notch (send `-120` for one notch down).
- **`type`** — `KEYEVENTF_UNICODE` down/up per character, so any code page
  (20 Turkish characters included) is exact. `\n`/`\r` become Enter and `\t`
  becomes Tab because many apps do not honor those as unicode events.
- **`key`** — names from the table below. The action is `"press"` (default),
  `"down"` or `"up"`, given as `params.action` or as a boolean
  `params.press`/`down`/`up`. An unknown name that is a single printable
  character is sent as unicode. Navigation keys get `KEYEVENTF_EXTENDEDKEY`.
- **`windows.list`** — Z order (topmost first), visible, non-cloaked, titled
  windows; `hwnd` is the handle as a number, `exe` is the full process image
  path (null if it could not be opened).
- **`windows.focus`** — restores the window first if minimized.
- **`windows.close`** — graceful: posts `WM_CLOSE`, exactly what the close
  box does; the target may still ask to save/discard or refuse.
- **`hotkey.register`** — `modifiers` is `["ctrl","alt"]`, `"ctrl+alt"` or a
  numeric bitmask (`ctrl`=2, `alt`=1, `shift`=4, `win`=8); `key` uses the key
  table below (`"f5"`, `"p"`, `"home"`, …). `MOD_NOREPEAT` is always added.
  The returned `id` (1..0xBFFF) is the one later delivered by hotkey events.
  Registering a combination owned by another app fails with
  `HOTKEY_ALREADY_REGISTERED`. A hotkey with **no** modifiers hijacks that
  key globally — register modifier combos unless you really mean it.
  Everything is released automatically when the process exits.
- **`uia.snapshot`** — one UIA walk of the **control view**: `hwnd` if given,
  else the foreground window (the whole desktop, `root.hwnd:0`, when the
  foreground window cannot be wrapped). All per-element data
  (`runtimeId`, `name`, `controlType`, `localizedControlType`,
  `automationId`, `bounds` (physical pixels, `null` when empty), `enabled`,
  `hwnd`) comes from a single cached pass; `elements` includes the root
  itself, and the sidecar's own process and its console window are excluded.
  `controlTypes` (`["Button","Edit"]`, `"Button,Edit"` or numeric UIA ids)
  filters **before** the `maxElements` cap (default 200; `matched` is the
  pre-cap count, `truncated` says matches were dropped). `query` filters
  further: `{name?, nameContains?, automationId?, className?, controlType?}`
  — every given term must match, `nameContains` is a case-insensitive
  substring, unknown fields are rejected. `timeoutMs` (default 15000,
  clamped 1 s–120 s) is a hard budget → `UIA_TIMEOUT`.
- **`uia.waitFor`** — polls every 250 ms until `query` matches inside `hwnd`
  when given, else inside the foreground window (a desktop-wide walk would
  outlast any budget). Exact terms become one UIA `FindFirst`;
  `nameContains` scans `FindAll` results, which is heavier per poll.
  `timeoutMs` (default 10000) is the deadline; expiry returns
  `{found:false}` — **not** an error. The deadline is checked between polls,
  so one in-flight poll can overshoot it; a worker stuck past
  `timeoutMs` + 2 s is abandoned and ALSO answers `{found:false}` (never
  `UIA_TIMEOUT`), so the host's request deadline must stay above
  `timeoutMs` + 2 s.
- **`uia.focused`** — the focused element as one snapshot-shaped record under
  `element` (same fields as snapshot elements).
- **`uia.invoke`** (M5b) — drives one element: `pattern` is `Invoke`
  (buttons, links, menu items), `Select` (list/tree items), `Toggle`
  (checkboxes) or `ExpandCollapse` (trees, combo boxes; `"expand":false`
  collapses). `runtimeId` is the array from a `uia.snapshot`/`uia.focused`
  element record; the sidecar resolves it from the desktop root and caches
  the element for 5 s so an act right after a snapshot is fast. Any failure
  (including `PATTERN_UNAVAILABLE`) drops the cache entry; a stale cached
  element is re-resolved once before `ELEMENT_NOT_FOUND`, and an elevated
  target answers `UIPI_BLOCKED`. ExpandCollapse results also echo `expand`.
- **`uia.setValue`** (M5b) — `ValuePattern.SetValue(value)` then a read-back:
  the result `value` is what the element reports *after* the set, since
  elements may coerce or refuse input. Same runtimeId/cache/error semantics
  as invoke; a missing Value pattern is `PATTERN_UNAVAILABLE`.
- **`uia.getProperty`** (M5b) — one live property of one element:
  `name`/`automationId`/`controlType` → string, `enabled` → boolean,
  `bounds` → `{x,y,width,height}` physical pixels or null, `value` → the
  ValuePattern value (null when the element has no Value support). Read-only.
- **`uia.focus`** (M5b) — `SetFocus` on the element; the result `runtimeId`
  is the element that actually holds focus afterwards (focus can be refused
  silently, so verify by comparing ids).
- **`ocr.recognize`** — `pngBase64` (raw base64, or a `data:` URL whose
  payload is stripped); `language` is a BCP-47 tag (default: the user
  profile's first language with an installed engine), engines are cached per
  language tag. Pipeline: `InMemoryRandomAccessStream`/`DataWriter` →
  `BitmapDecoder` → `SoftwareBitmap` (auto-converted to `Gray8`/`Bgra8`,
  the only formats OcrEngine accepts) → `RecognizeAsync`. `lines` carry no
  rect in the WinRT contract, so each line box is the union of its word
  boxes (`null` for empty lines); word boxes come straight from the engine.
  `available_languages` lists installed recognizers (requires Windows 10+);
  an uninstalled language fails with `OCR_LANGUAGE_UNAVAILABLE` naming them.
  `timeoutMs` default 30000, clamped 1 s–120 s → `OCR_TIMEOUT`.

Key names (lowercase): `a`–`z`, `0`–`9`, `f1`–`f24`, `space` `enter`
`return` `tab` `esc` `backspace` `delete` `del` `insert` `up` `down` `left`
`right` `home` `end` `pageup` `pgup` `pagedown` `pgdn`, modifiers `ctrl`
`lctrl` `rctrl` `alt` `lalt` `ralt` `shift` `lshift` `rshift` `win` `lwin`
`rwin` `meta` `cmd` `super`, plus `capslock` `numlock` `scrolllock`
`printscreen` `prtsc` `pause` `break` `apps`, US-layout punctuation names
(`minus` `dash` `plus` `equal` `comma` `period` `dot` `slash` `semicolon`
`apostrophe` `quote` `backquote` `backtick` `grave` `leftbracket`
`rightbracket` `backslash`) and `numpad0`–`numpad9` `multiply` `add`
`subtract` `decimal` `divide`.

### Error codes

| code                          | meaning                                                        |
| ----------------------------- | -------------------------------------------------------------- |
| `PARSE_ERROR`                 | line is not a JSON object                                      |
| `INVALID_REQUEST`             | request has no string `method`                                 |
| `METHOD_NOT_FOUND`            | unknown method                                                 |
| `INVALID_PARAMS`              | missing/mistyped parameter (message says which)                |
| `DISPLAY_NOT_FOUND`           | unknown `displayId`, or no primary display                      |
| `REGION_OUT_OF_BOUNDS`        | capture region misses the display                              |
| `CAPTURE_FAILED`              | GetDC/BitBlt/etc. failed; message includes `GetLastError`     |
| `UIPI_BLOCKED`                | SendInput returned 0 (elevated foreground window or UIA act target); with `GetLastError` |
| `SENDINPUT_PARTIAL`           | SendInput delivered fewer events than requested                |
| `WINDOW_NOT_FOUND`            | hwnd is not a window                                           |
| `ELEMENT_NOT_FOUND`           | no live element with that runtimeId (M5b act methods)          |
| `PATTERN_UNAVAILABLE`         | the element does not support the requested pattern (M5b)       |
| `FOCUS_FAILED`                | SetForegroundWindow failed (foreground permission)             |
| `POST_FAILED`                 | PostMessage(WM_CLOSE) failed                                   |
| `HOTKEY_ALREADY_REGISTERED`   | combination owned by another process                            |
| `HOTKEY_REGISTER_FAILED`      | other RegisterHotKey failure, with `GetLastError`              |
| `HOTKEY_UNREGISTER_FAILED`    | UnregisterHotKey failed                                        |
| `HOTKEY_NOT_FOUND`            | id was never registered here                                   |
| `HOTKEY_THREAD_UNAVAILABLE`   | the message-loop thread is not running                         |
| `HOTKEY_TIMEOUT`              | the message-loop thread did not answer (10 s)                 |
| `UIA_TIMEOUT`                 | the UIA worker exceeded `timeoutMs`; it keeps running in the background |
| `UIA_ERROR`                   | unexpected UIA failure; message includes the CLR exception    |
| `OCR_TIMEOUT`                 | the OCR worker exceeded `timeoutMs` (join or a single WinRT op) |
| `OCR_ERROR`                    | unexpected WinRT failure; message includes the CLR exception  |
| `OCR_DECODE_FAILED`           | PNG decode / SoftwareBitmap step failed                       |
| `OCR_RECOGNIZE_FAILED`        | RecognizeAsync failed (bad or oversize image)                 |
| `OCR_ENGINE_UNAVAILABLE`      | no engine for the user profile languages; message lists available |
| `OCR_INVALID_LANGUAGE`        | `language` is not a well-formed BCP-47 tag                   |
| `OCR_LANGUAGE_UNAVAILABLE`    | tag well-formed but not installed; message lists available   |
| `INTERNAL_ERROR`              | unexpected exception; message includes the CLR type           |

## DPI and coordinates

`Program.Main` sets, in order of preference:
`SetProcessDpiAwarenessContext(-4)` (per-monitor-v2) →
`SetProcessDpiAwareness(2)` (per-monitor, shcore) → `SetProcessDPIAware()`
(system). The achieved mode is logged to stderr at startup.

Consequences:

- **every coordinate in and out of this process is physical pixels** — no
  `DPI_SCALE` factor is needed anywhere; mixed-DPI multi-monitor layouts
  work natively;
- `displays` reports the true monitor geometry and `scale` per monitor
  (`GetDpiForMonitor`, device-caps fallback);
- the host only needs `scale` to interpret sizes logically; it must not
  multiply coordinates by it.

## Threading model

- The main thread reads stdin and dispatches synchronously — responses keep
  request order and there is one input event batch per line, so concurrent
  input never interleaves.
- The hotkey loop runs on its own background thread with its own message
  queue; `RegisterHotKey`/`UnregisterHotKey` execute there via a command
  queue, and `WM_HOTKEY` messages are written as event lines through the
  same stdout lock as responses.
- UIA and OCR requests each run on a one-shot background MTA thread joined
  with `timeoutMs`: a hung worker answers `UIA_TIMEOUT`/`OCR_TIMEOUT` and is
  left to finish (and die) in the background — it can never block the stdin
  loop, and background threads never block process exit. UIA clients must
  run on MTA, which also keeps the WinRT async waits (OCR) pump-free.
- stdin EOF exits the process (exit code 0); the OS releases all hotkeys
  with the dying thread.

## Limitations / non-goals

- No input injection into **elevated** windows: blocked by UIPI and reported
  as `UIPI_BLOCKED`. The host should surface that distinctly.
- No input on the secure desktop (UAC prompts), and `windows.focus` obeys
  the usual Windows foreground-permission rules (it can fail; reported).
- `windows.close` is graceful only — apps may cancel it.
- `type` injects characters; it does not drive IME composition.
- `uia.*` walks the **control view** (not raw text runs). The reads
  (snapshot/waitFor/focused/getProperty) are read-only; the act methods
  (`invoke`, `setValue`, `focus`) change UI state through UIA patterns, and
  elevated targets refuse them with `UIPI_BLOCKED`. UIA property values come
  from the target process, so a frozen app stalls any `uia.*` call until its
  `timeoutMs`; elevated apps may return partial data.
- `ocr.recognize` needs Windows 10+ and only recognizes the installed
  languages (`available_languages` reports them). Word boxes are physical
  pixels in the image's own coordinate space.

## Smoke test

```
> {"id":1,"method":"ping"}
{"id":1,"ok":true,"result":{"pong":true,"pid":42136,"version":"0.1.0"}}
> {"id":2,"method":"displays"}
{"id":2,"ok":true,"result":[{"id":65537,"name":"\\.\DISPLAY1","x":0,"y":0,"width":1920,"height":1080,"scale":1,"primary":true}]}
> {"id":3,"method":"uia.snapshot","params":{"maxElements":50}}
{"id":3,"ok":true,"result":{"root":{"hwnd":2363836,"title":"…","name":"…","pid":36536},"elements":[{"runtimeId":[42,2363836],"name":"…","controlType":"Window","localizedControlType":"window","automationId":"","bounds":{"x":1920,"y":0,"width":1920,"height":1080},"enabled":true,"hwnd":2363836},…],"count":50,"matched":85,"truncated":true,"elapsedMs":184}}
> {"id":4,"method":"ocr.recognize","params":{"pngBase64":"…"}}
{"id":4,"ok":true,"result":{"text":"Hello 42","language_used":"en-US","available_languages":["bg","en-US"],"lines":[{"text":"Hello 42","x":25,"y":32,"width":244,"height":47,"words":[{"text":"Hello","x":25,"y":32,"width":153,"height":47},{"text":"42","x":201,"y":32,"width":68,"height":46}]}]}}
> {"id":5,"method":"uia.getProperty","params":{"runtimeId":[42,4261858,4,2],"property":"name"}}
{"id":5,"ok":true,"result":{"property":"name","value":"Windows PowerShell"}}
> {"id":6,"method":"uia.invoke","params":{"runtimeId":[42,4261858,4,2],"pattern":"Invoke"}}
{"id":6,"ok":false,"error":{"code":"PATTERN_UNAVAILABLE","message":"the element does not support the Invoke pattern"}}
```
