# win-sidecar — native Windows sidecar (M4.1 / WS4.1)

`sidecar.exe` is a small native Windows helper for the computer-use MCP
server. The host spawns it lazily and talks NDJSON over stdin/stdout:

- one JSON object per line, flushed line by line;
- stdout is protocol only; stderr carries a few diagnostics (e.g. the DPI
  awareness mode achieved at startup);
- the process exits with code 0 when stdin closes.

It gives the host per-monitor-DPI-aware display enumeration, screen capture
(PNG/base64), SendInput mouse+keyboard, window list/focus/close and global
hotkeys with push events — the things that are slow or unreliable from the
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
| `build.ps1`   | the build script                                                      |

## Build

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native/win-sidecar/build.ps1
```

Which runs, from `native/win-sidecar`:

```
%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /langversion:5 /platform:x64 /target:exe /out:sidecar.exe /r:System.Web.Extensions.dll /r:System.Drawing.dll /r:System.Core.dll *.cs
```

The script fails with the compiler exit code on any error and produces
`sidecar.exe` next to the sources. Requires the inbox .NET Framework 4.x
compiler (present on every supported Windows install).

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
| `windowAtPoint`    | `x`,`y`                                  | `{found,hwnd,title,pid,exe}`                               |
| `hotkey.register`  | `modifiers`, `key`                       | `{id}`                                                     |
| `hotkey.unregister`| `id`                                     | `{id,unregistered:true}`                                   |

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
| `UIPI_BLOCKED`                | SendInput returned 0 (elevated foreground window); with `GetLastError` |
| `SENDINPUT_PARTIAL`           | SendInput delivered fewer events than requested                |
| `WINDOW_NOT_FOUND`            | hwnd is not a window                                           |
| `FOCUS_FAILED`                | SetForegroundWindow failed (foreground permission)             |
| `POST_FAILED`                 | PostMessage(WM_CLOSE) failed                                   |
| `HOTKEY_ALREADY_REGISTERED`   | combination owned by another process                            |
| `HOTKEY_REGISTER_FAILED`      | other RegisterHotKey failure, with `GetLastError`              |
| `HOTKEY_UNREGISTER_FAILED`    | UnregisterHotKey failed                                        |
| `HOTKEY_NOT_FOUND`            | id was never registered here                                   |
| `HOTKEY_THREAD_UNAVAILABLE`   | the message-loop thread is not running                         |
| `HOTKEY_TIMEOUT`              | the message-loop thread did not answer (10 s)                 |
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
- stdin EOF exits the process (exit code 0); the OS releases all hotkeys
  with the dying thread.

## Limitations / non-goals

- No input injection into **elevated** windows: blocked by UIPI and reported
  as `UIPI_BLOCKED`. The host should surface that distinctly.
- No input on the secure desktop (UAC prompts), and `windows.focus` obeys
  the usual Windows foreground-permission rules (it can fail; reported).
- `windows.close` is graceful only — apps may cancel it.
- `type` injects characters; it does not drive IME composition.
- UIA/OCR are out of scope here (M5a adds `Uia.cs`/`Ocr.cs`).

## Smoke test

```
> {"id":1,"method":"ping"}
{"id":1,"ok":true,"result":{"pong":true,"pid":42136,"version":"0.1.0"}}
> {"id":2,"method":"displays"}
{"id":2,"ok":true,"result":[{"id":65537,"name":"\\.\DISPLAY1","x":0,"y":0,"width":1920,"height":1080,"scale":1,"primary":true}]}
```
