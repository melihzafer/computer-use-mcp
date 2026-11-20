// Synthetic mouse and keyboard input via SendInput, plus the shared virtual-key
// table (also used by the hotkey registry).
//
// Coordinates are absolute virtual-screen pixels, normalized to 0..65535 with
// MOUSEEVENTF_VIRTUALDESK so secondary monitors with negative origins work.
// Text goes out as KEYEVENTF_UNICODE so any code page (Turkish included) is
// correct. SendInput returning 0 (UIPI block) surfaces as UIPI_BLOCKED.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace WinSidecar
{
    internal static class Input
    {
        private const uint InputTypeMouse = 0;
        private const uint InputTypeKeyboard = 1;

        private const uint KeyboardEventExtendedKey = 0x0001;
        private const uint KeyboardEventKeyUp = 0x0002;
        private const uint KeyboardEventUnicode = 0x0004;

        private const uint MouseEventMove = 0x0001;
        private const uint MouseEventLeftDown = 0x0002;
        private const uint MouseEventLeftUp = 0x0004;
        private const uint MouseEventRightDown = 0x0008;
        private const uint MouseEventRightUp = 0x0010;
        private const uint MouseEventMiddleDown = 0x0020;
        private const uint MouseEventMiddleUp = 0x0040;
        private const uint MouseEventWheel = 0x0800;
        private const uint MouseEventHWheel = 0x1000;
        private const uint MouseEventVirtualDesk = 0x4000;
        private const uint MouseEventAbsolute = 0x8000;

        private const ushort VkReturn = 0x0D;
        private const ushort VkTab = 0x09;

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct INPUTUNION
        {
            [FieldOffset(0)]
            public MOUSEINPUT mi;
            [FieldOffset(0)]
            public KEYBDINPUT ki;
            [FieldOffset(0)]
            public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public uint type;
            public INPUTUNION u;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        private static readonly Dictionary<string, ushort> VkMap = BuildVkMap();

        // ---- methods ---------------------------------------------------------

        public static Dictionary<string, object> Move(Dictionary<string, object> p)
        {
            int x = Rpc.RequireInt(p, "x");
            int y = Rpc.RequireInt(p, "y");

            RECT v = Displays.VirtualScreen();
            int vw = v.Right - v.Left;
            int vh = v.Bottom - v.Top;
            if (vw < 1) { vw = 1; }
            if (vh < 1) { vh = 1; }
            int nx = Clamp((int)Math.Round((x - v.Left) * 65535.0 / (vw - 1)), 0, 65535);
            int ny = Clamp((int)Math.Round((y - v.Top) * 65535.0 / (vh - 1)), 0, 65535);

            INPUT i = MouseButtonEvent(MouseEventMove | MouseEventAbsolute | MouseEventVirtualDesk);
            i.u.mi.dx = nx;
            i.u.mi.dy = ny;
            SendAll(new INPUT[] { i });

            Dictionary<string, object> r = new Dictionary<string, object>();
            r["x"] = x;
            r["y"] = y;
            return r;
        }

        public static Dictionary<string, object> Click(Dictionary<string, object> p)
        {
            string button = Rpc.RequireString(p, "button");
            bool dbl = Rpc.GetBool(p, "double", false);
            uint down, up;
            ButtonFlags(button, out down, out up);
            List<INPUT> list = new List<INPUT>();
            list.Add(MouseButtonEvent(down));
            list.Add(MouseButtonEvent(up));
            if (dbl)
            {
                list.Add(MouseButtonEvent(down));
                list.Add(MouseButtonEvent(up));
            }
            SendAll(list.ToArray());
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["button"] = button;
            r["double"] = dbl;
            return r;
        }

        public static Dictionary<string, object> Button(Dictionary<string, object> p, bool pressDown)
        {
            string button = Rpc.RequireString(p, "button");
            uint down, up;
            ButtonFlags(button, out down, out up);
            SendAll(new INPUT[] { MouseButtonEvent(pressDown ? down : up) });
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["button"] = button;
            r["state"] = pressDown ? "down" : "up";
            return r;
        }

        // Wheel semantics follow Win32: dy > 0 rotates away from the user
        // (scrolls up), dx > 0 tilts right. 120 per notch.
        public static Dictionary<string, object> Scroll(Dictionary<string, object> p)
        {
            int dx = Rpc.GetInt(p, "dx", 0);
            int dy = Rpc.GetInt(p, "dy", 0);
            List<INPUT> list = new List<INPUT>();
            if (dy != 0)
            {
                INPUT i = MouseButtonEvent(MouseEventWheel);
                i.u.mi.mouseData = unchecked((uint)dy);
                list.Add(i);
            }
            if (dx != 0)
            {
                INPUT i = MouseButtonEvent(MouseEventHWheel);
                i.u.mi.mouseData = unchecked((uint)dx);
                list.Add(i);
            }
            if (list.Count > 0)
            {
                SendAll(list.ToArray());
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["dx"] = dx;
            r["dy"] = dy;
            return r;
        }

        // Types text exactly as given, via KEYEVENTF_UNICODE down/up pairs.
        // \n and \r are sent as Enter and \t as Tab because many apps do not
        // translate those as raw unicode events.
        public static Dictionary<string, object> Type(Dictionary<string, object> p)
        {
            string text = Rpc.RequireString(p, "text");
            List<INPUT> list = new List<INPUT>();
            foreach (char c in text)
            {
                if (c == '\n' || c == '\r')
                {
                    AddVkEvent(list, VkReturn, false);
                    AddVkEvent(list, VkReturn, true);
                }
                else if (c == '\t')
                {
                    AddVkEvent(list, VkTab, false);
                    AddVkEvent(list, VkTab, true);
                }
                else
                {
                    AddUnicodeEvent(list, c, false);
                    AddUnicodeEvent(list, c, true);
                }
            }
            if (list.Count > 0)
            {
                SendAll(list.ToArray());
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["chars"] = text.Length;
            return r;
        }

        // Key by name with an action of "press" (default), "down" or "up".
        // The action may be given as params.action or as a boolean
        // params.press / params.down / params.up.
        public static Dictionary<string, object> Key(Dictionary<string, object> p)
        {
            string name = Rpc.RequireString(p, "key");
            string action = Rpc.GetString(p, "action", null);
            if (action == null || action.Trim().Length == 0)
            {
                if (Rpc.GetBool(p, "press", false)) { action = "press"; }
                else if (Rpc.GetBool(p, "down", false)) { action = "down"; }
                else if (Rpc.GetBool(p, "up", false)) { action = "up"; }
                else { action = "press"; }
            }
            action = action.Trim().ToLowerInvariant();
            if (action != "press" && action != "down" && action != "up")
            {
                throw new SidecarException("INVALID_PARAMS", "\"action\" must be one of press, down, up");
            }

            List<INPUT> list = new List<INPUT>();
            ushort vk = TryGetVk(name);
            if (vk != 0)
            {
                if (action == "down") { AddVkEvent(list, vk, false); }
                else if (action == "up") { AddVkEvent(list, vk, true); }
                else { AddVkEvent(list, vk, false); AddVkEvent(list, vk, true); }
            }
            else
            {
                // Unknown name that is a single printable character: send it as
                // unicode so layout-dependent keys still type correctly.
                string trimmed = name.Trim();
                if (trimmed.Length == 1)
                {
                    char c = trimmed[0];
                    if (action == "down") { AddUnicodeEvent(list, c, false); }
                    else if (action == "up") { AddUnicodeEvent(list, c, true); }
                    else { AddUnicodeEvent(list, c, false); AddUnicodeEvent(list, c, true); }
                }
                else
                {
                    throw new SidecarException("INVALID_PARAMS", "unknown key \"" + name + "\"");
                }
            }
            if (list.Count > 0)
            {
                SendAll(list.ToArray());
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["key"] = name;
            r["action"] = action;
            return r;
        }

        // Shared with Hotkeys: VK code for a key name, 0 when unknown.
        public static ushort TryGetVk(string name)
        {
            if (name == null)
            {
                return 0;
            }
            string k = name.Trim().ToLowerInvariant();
            if (k.Length == 0)
            {
                return 0;
            }
            ushort vk;
            if (VkMap.TryGetValue(k, out vk))
            {
                return vk;
            }
            return 0;
        }

        // ---- internals -------------------------------------------------------

        private static void SendAll(INPUT[] inputs)
        {
            if (inputs == null || inputs.Length == 0)
            {
                return;
            }
            int size = Marshal.SizeOf(typeof(INPUT));
            uint sent = SendInput((uint)inputs.Length, inputs, size);
            if (sent == (uint)inputs.Length)
            {
                return;
            }
            int err = Marshal.GetLastWin32Error();
            if (sent == 0)
            {
                // UIPI: the foreground window is running at a higher integrity
                // level than this process, so input is silently dropped.
                throw new SidecarException("UIPI_BLOCKED",
                    "SendInput returned 0; input was blocked (UIPI / elevated foreground window). GetLastError=" + err);
            }
            throw new SidecarException("SENDINPUT_PARTIAL",
                "SendInput delivered " + sent + " of " + inputs.Length + " events. GetLastError=" + err);
        }

        private static INPUT MouseButtonEvent(uint flags)
        {
            INPUT i = new INPUT();
            i.type = InputTypeMouse;
            i.u.mi.dwFlags = flags;
            return i;
        }

        private static void ButtonFlags(string button, out uint down, out uint up)
        {
            string b = button == null ? "" : button.Trim().ToLowerInvariant();
            if (b == "left" || b == "l")
            {
                down = MouseEventLeftDown;
                up = MouseEventLeftUp;
                return;
            }
            if (b == "right" || b == "r")
            {
                down = MouseEventRightDown;
                up = MouseEventRightUp;
                return;
            }
            if (b == "middle" || b == "m")
            {
                down = MouseEventMiddleDown;
                up = MouseEventMiddleUp;
                return;
            }
            throw new SidecarException("INVALID_PARAMS",
                "unknown button \"" + button + "\" (expected left, right or middle)");
        }

        private static void AddVkEvent(List<INPUT> list, ushort vk, bool keyUp)
        {
            INPUT i = new INPUT();
            i.type = InputTypeKeyboard;
            i.u.ki.wVk = vk;
            uint flags = keyUp ? KeyboardEventKeyUp : 0;
            if (NeedsExtended(vk))
            {
                flags = flags | KeyboardEventExtendedKey;
            }
            i.u.ki.dwFlags = flags;
            list.Add(i);
        }

        private static void AddUnicodeEvent(List<INPUT> list, char c, bool keyUp)
        {
            INPUT i = new INPUT();
            i.type = InputTypeKeyboard;
            i.u.ki.wVk = 0;
            i.u.ki.wScan = c;
            i.u.ki.dwFlags = KeyboardEventUnicode | (keyUp ? KeyboardEventKeyUp : 0);
            list.Add(i);
        }

        // PageUp..Down range (0x21-0x28), Insert (0x2D) and Delete (0x2E) are
        // extended keys; without the flag some apps misread them.
        private static bool NeedsExtended(ushort vk)
        {
            return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E;
        }

        private static int Clamp(int v, int lo, int hi)
        {
            if (v < lo) { return lo; }
            if (v > hi) { return hi; }
            return v;
        }

        private static Dictionary<string, ushort> BuildVkMap()
        {
            Dictionary<string, ushort> m = new Dictionary<string, ushort>();
            // Letters and digits.
            for (int c = 'a'; c <= 'z'; c++)
            {
                m[new string((char)c, 1)] = (ushort)(c - 32);
            }
            for (int d = '0'; d <= '9'; d++)
            {
                m[new string((char)d, 1)] = (ushort)d;
            }
            // Control / whitespace.
            m["space"] = 0x20;
            m["enter"] = 0x0D;
            m["return"] = 0x0D;
            m["tab"] = 0x09;
            m["esc"] = 0x1B;
            m["escape"] = 0x1B;
            m["backspace"] = 0x08;
            // Editing / navigation.
            m["delete"] = 0x2E;
            m["del"] = 0x2E;
            m["insert"] = 0x2D;
            m["ins"] = 0x2D;
            m["up"] = 0x26;
            m["down"] = 0x28;
            m["left"] = 0x25;
            m["right"] = 0x27;
            m["home"] = 0x24;
            m["end"] = 0x23;
            m["pageup"] = 0x21;
            m["pgup"] = 0x21;
            m["pagedown"] = 0x22;
            m["pgdn"] = 0x22;
            // Function keys F1..F24.
            for (int f = 1; f <= 24; f++)
            {
                m["f" + f] = (ushort)(0x6F + f);
            }
            // Modifiers (left-hand instance unless an r-variant is named).
            m["ctrl"] = 0xA2;
            m["control"] = 0xA2;
            m["lctrl"] = 0xA2;
            m["rctrl"] = 0xA3;
            m["alt"] = 0xA4;
            m["lalt"] = 0xA4;
            m["ralt"] = 0xA5;
            m["shift"] = 0xA0;
            m["lshift"] = 0xA0;
            m["rshift"] = 0xA1;
            m["win"] = 0x5B;
            m["lwin"] = 0x5B;
            m["rwin"] = 0x5C;
            m["meta"] = 0x5B;
            m["cmd"] = 0x5B;
            m["super"] = 0x5B;
            // Toggles and misc.
            m["capslock"] = 0x14;
            m["caps"] = 0x14;
            m["numlock"] = 0x90;
            m["scrolllock"] = 0x91;
            m["printscreen"] = 0x2C;
            m["prtsc"] = 0x2C;
            m["prtscn"] = 0x2C;
            m["pause"] = 0x13;
            m["break"] = 0x13;
            m["apps"] = 0x5D;
            // Common OEM keys (US layout names).
            m["minus"] = 0xBD;
            m["dash"] = 0xBD;
            m["plus"] = 0xBB;
            m["equal"] = 0xBB;
            m["equals"] = 0xBB;
            m["comma"] = 0xBC;
            m["period"] = 0xBE;
            m["dot"] = 0xBE;
            m["slash"] = 0xBF;
            m["semicolon"] = 0xBA;
            m["apostrophe"] = 0xDE;
            m["quote"] = 0xDE;
            m["backquote"] = 0xC0;
            m["backtick"] = 0xC0;
            m["grave"] = 0xC0;
            m["leftbracket"] = 0xDB;
            m["bracketleft"] = 0xDB;
            m["rightbracket"] = 0xDD;
            m["bracketright"] = 0xDD;
            m["backslash"] = 0xDC;
            // Numpad.
            for (int n = 0; n <= 9; n++)
            {
                m["numpad" + n] = (ushort)(0x60 + n);
            }
            m["multiply"] = 0x6A;
            m["numpadmultiply"] = 0x6A;
            m["add"] = 0x6B;
            m["numpadadd"] = 0x6B;
            m["subtract"] = 0x6D;
            m["numpadsubtract"] = 0x6D;
            m["decimal"] = 0x6E;
            m["numpaddecimal"] = 0x6E;
            m["divide"] = 0x6F;
            m["numpaddivide"] = 0x6F;
            return m;
        }
    }
}
