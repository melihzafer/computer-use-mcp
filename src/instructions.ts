/**
 * Server instructions (M2.5 / WS2.5, re-routed for M7.2): the short
 * routing guide sent to clients in `InitializeResult.instructions`.
 *
 * Distilled from the `computer` tool's description (tools/computer.ts) —
 * the same key rules, compressed to a routing guide: how to observe, how
 * to interact, where the gated tools live. Since M7 the guide leads with
 * the consolidated v2 names (`system`, `window`, `app`, `clipboard`,
 * `batch`) and names the v1 spellings only as aliases, so a client
 * holding either vocabulary follows it. Kept to ~300 tokens because
 * clients embed it in every session prompt; the per-tool details stay in
 * each tool's description. `instructions.test.ts` guards the budget and
 * the pinned tokens.
 */
export const SERVER_INSTRUCTIONS = `You control a desktop through computer-use-mcp. Routing guide:

Start: call system (v1 alias system_info) once (OS, displays, active window, policy). See the screen with computer get_screenshot. On Windows drive elements refs-first: snapshot, act on refs (act {ref: "e12", action: "click"}), wait for UI changes; a stale ref says so — snapshot again and re-select. For raw element coordinates fall back to list_ui_elements or annotated_screenshot; read on-screen text with ocr.

Windows: window (v1 aliases list_windows, manage_window) — action "list" shows every open window; other actions (focus, minimize, maximize, restore, close, move, resize) target ONE window by exact title.

Launch apps with app (v1 alias open_application) — name, path, or http(s):// URL; never hunt for icons.

Typing: prefer clipboard (action "write"; v1 alias clipboard_write), then paste (ctrl+v / cmd+v), over computer type for long or special-character text. Prefer keyboard shortcuts over clicks (Windows: Win, Alt+Tab, Win+Up, Win+D, Alt+F4, F2, Win+L).

Clicking: take a screenshot first to confirm coordinates; centre the cursor tip on the element; after clicking, check the crosshair in the next screenshot and adjust if the target was missed. If a click has no visible effect, take a fresh screenshot — the window may need focus first.

Sequences: batch (v1 alias computer_batch) runs up to 50 computer actions in one call; fill_form fills several fields; multi_select ctrl/shift-clicks items; macro_run replays saved macros; wait_for polls until a condition holds.

Multi-monitor: list_displays enumerates monitors; pass the same display id to capture and input. Fractional scaling on a secondary monitor needs COMPUTER_USE_DPI_SCALE set.

Gated tools (run_powershell, file_system, browser_*, record_*, web_scrape) may be absent or denied by the effective policy. Read the policy://effective resource before changing configuration; the status resource reports platform and auth mode.`;
