// Global hotkeys via RegisterHotKey (MOD_NOREPEAT) on a dedicated thread that
// owns its message loop. WM_HOTKEY thread messages are translated into
// {"event":"hotkey","id":N} lines on stdout. Register/unregister run on that
// same thread (RegisterHotKey is thread-affine), synchronized through a
// command queue + PostThreadMessage.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;

namespace WinSidecar
{
    internal static class Hotkeys
    {
        private const uint WmHotkey = 0x0312;
        private const uint WmApp = 0x8000;
        private const uint WmAppCommand = WmApp + 1;
        private const uint PmRemove = 1;

        private const uint ModAlt = 0x0001;
        private const uint ModControl = 0x0002;
        private const uint ModShift = 0x0004;
        private const uint ModWin = 0x0008;
        private const uint ModNoRepeat = 0x4000;

        private const int MaxHotkeyId = 0xBFFF; // RegisterHotKey id limit
        private const int ErrorHotkeyAlreadyRegistered = 1409;
        private const int CommandTimeoutMs = 10000;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public POINT pt;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, ushort vk);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnregisterHotKey(IntPtr hwnd, int id);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PostThreadMessageW(uint threadId, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern int GetMessageW(out MSG msg, IntPtr hwnd, uint msgFilterMin, uint msgFilterMax);

        [DllImport("user32.dll")]
        private static extern bool PeekMessageW(out MSG msg, IntPtr hwnd, uint msgFilterMin, uint msgFilterMax,
            uint removeFlags);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        private sealed class Command
        {
            public bool Register;
            public int Id;
            public uint Mods;
            public ushort Vk;
            public bool Ok;
            public int WinError;
            public ManualResetEvent Done;
        }

        private static readonly object Sync = new object();
        private static readonly Queue<Command> Commands = new Queue<Command>();
        private static readonly Dictionary<int, bool> Registered = new Dictionary<int, bool>();
        private static ManualResetEvent _started;
        private static uint _loopThreadId;
        private static int _nextId = 1;

        public static void Start()
        {
            _started = new ManualResetEvent(false);
            Thread t = new Thread(new ThreadStart(RunLoop));
            t.IsBackground = true;
            t.Name = "win-sidecar hotkey loop";
            t.Start();
            _started.WaitOne(5000);
            if (_loopThreadId == 0)
            {
                Rpc.Log("hotkey: message loop failed to start");
            }
        }

        // modifiers: ["ctrl","alt"] | "ctrl+alt" | numeric bitmask. key: any name
        // from the Input key table ("f5", "p", "home", ...).
        public static Dictionary<string, object> Register(Dictionary<string, object> p)
        {
            uint mods = ParseModifiers(Rpc.GetField(p, "modifiers", null)) | ModNoRepeat;
            string keyName = Rpc.RequireString(p, "key");
            ushort vk = Input.TryGetVk(keyName);
            if (vk == 0)
            {
                throw new SidecarException("INVALID_PARAMS", "unknown key \"" + keyName + "\"");
            }
            if (_loopThreadId == 0)
            {
                throw new SidecarException("HOTKEY_THREAD_UNAVAILABLE", "hotkey message loop is not running");
            }

            int id;
            lock (Sync)
            {
                do
                {
                    id = _nextId;
                    _nextId = _nextId + 1;
                    if (_nextId > MaxHotkeyId)
                    {
                        _nextId = 1;
                    }
                }
                while (Registered.ContainsKey(id));
                Registered[id] = true;
            }

            Command c = new Command();
            c.Register = true;
            c.Id = id;
            c.Mods = mods;
            c.Vk = vk;
            c.Done = new ManualResetEvent(false);
            lock (Sync)
            {
                Commands.Enqueue(c);
            }
            PostThreadMessageW(_loopThreadId, WmAppCommand, IntPtr.Zero, IntPtr.Zero);

            if (!c.Done.WaitOne(CommandTimeoutMs))
            {
                lock (Sync) { Registered.Remove(id); }
                throw new SidecarException("HOTKEY_TIMEOUT", "hotkey thread did not respond in time");
            }
            if (!c.Ok)
            {
                lock (Sync) { Registered.Remove(id); }
                if (c.WinError == ErrorHotkeyAlreadyRegistered)
                {
                    throw new SidecarException("HOTKEY_ALREADY_REGISTERED",
                        "the key combination is already registered by another application");
                }
                throw new SidecarException("HOTKEY_REGISTER_FAILED",
                    "RegisterHotKey failed, GetLastError=" + c.WinError);
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["id"] = id;
            return r;
        }

        public static Dictionary<string, object> Unregister(Dictionary<string, object> p)
        {
            int id = Rpc.RequireInt(p, "id");
            lock (Sync)
            {
                if (!Registered.ContainsKey(id))
                {
                    throw new SidecarException("HOTKEY_NOT_FOUND", "no hotkey registered with id " + id);
                }
            }
            if (_loopThreadId == 0)
            {
                throw new SidecarException("HOTKEY_THREAD_UNAVAILABLE", "hotkey message loop is not running");
            }
            Command c = new Command();
            c.Register = false;
            c.Id = id;
            c.Done = new ManualResetEvent(false);
            lock (Sync)
            {
                Commands.Enqueue(c);
            }
            PostThreadMessageW(_loopThreadId, WmAppCommand, IntPtr.Zero, IntPtr.Zero);

            if (!c.Done.WaitOne(CommandTimeoutMs))
            {
                throw new SidecarException("HOTKEY_TIMEOUT", "hotkey thread did not respond in time");
            }
            if (!c.Ok)
            {
                throw new SidecarException("HOTKEY_UNREGISTER_FAILED",
                    "UnregisterHotKey failed, GetLastError=" + c.WinError);
            }
            lock (Sync) { Registered.Remove(id); }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["id"] = id;
            r["unregistered"] = true;
            return r;
        }

        // ---- hotkey thread ---------------------------------------------------

        private static void RunLoop()
        {
            try
            {
                _loopThreadId = GetCurrentThreadId();
                MSG warmup;
                // Force message-queue creation so PostThreadMessage never races.
                PeekMessageW(out warmup, IntPtr.Zero, 0, 0, PmRemove);
                _started.Set();

                MSG msg;
                while (true)
                {
                    int r = GetMessageW(out msg, IntPtr.Zero, 0, 0);
                    if (r == 0 || r == -1)
                    {
                        break; // WM_QUIT or error
                    }
                    if (msg.message == WmHotkey)
                    {
                        Dictionary<string, object> data = new Dictionary<string, object>();
                        data["id"] = msg.wParam.ToInt32();
                        Rpc.WriteEvent("hotkey", data);
                    }
                    else if (msg.message == WmAppCommand)
                    {
                        DrainCommands();
                    }
                }
            }
            catch (Exception ex)
            {
                Rpc.Log("hotkey: loop terminated: " + ex.Message);
            }
            finally
            {
                _loopThreadId = 0;
            }
        }

        private static void DrainCommands()
        {
            while (true)
            {
                Command c;
                lock (Sync)
                {
                    if (Commands.Count == 0)
                    {
                        return;
                    }
                    c = Commands.Dequeue();
                }
                bool ok;
                if (c.Register)
                {
                    ok = RegisterHotKey(IntPtr.Zero, c.Id, c.Mods, c.Vk);
                }
                else
                {
                    ok = UnregisterHotKey(IntPtr.Zero, c.Id);
                }
                c.Ok = ok;
                c.WinError = Marshal.GetLastWin32Error();
                c.Done.Set();
            }
        }

        // ---- modifiers -------------------------------------------------------

        private static uint ParseModifiers(object v)
        {
            if (v == null)
            {
                return 0;
            }
            // JavaScriptSerializer hands arrays back as ArrayList, not object[],
            // so enumerate any IEnumerable except strings.
            System.Collections.IEnumerable arr = (v is string) ? null : v as System.Collections.IEnumerable;
            if (arr != null)
            {
                uint m = 0;
                foreach (object item in arr)
                {
                    m = m | ModifierName(item == null
                        ? ""
                        : Convert.ToString(item, CultureInfo.InvariantCulture));
                }
                return m;
            }
            string s = v as string;
            if (s != null)
            {
                string t = s.Trim();
                if (t.Length == 0)
                {
                    return 0;
                }
                uint m = 0;
                string[] parts = t.Split('+');
                foreach (string part in parts)
                {
                    string piece = part.Trim();
                    if (piece.Length == 0)
                    {
                        continue;
                    }
                    m = m | ModifierName(piece);
                }
                return m;
            }
            try
            {
                long n = Convert.ToInt64(v, CultureInfo.InvariantCulture);
                return unchecked((uint)n);
            }
            catch (Exception)
            {
                throw new SidecarException("INVALID_PARAMS",
                    "\"modifiers\" must be a string, an array of strings or a bitmask");
            }
        }

        private static uint ModifierName(string s)
        {
            string k = s == null ? "" : s.Trim().ToLowerInvariant();
            if (k.Length == 0)
            {
                return 0;
            }
            if (k == "alt") { return ModAlt; }
            if (k == "ctrl" || k == "control") { return ModControl; }
            if (k == "shift") { return ModShift; }
            if (k == "win" || k == "super" || k == "meta" || k == "cmd") { return ModWin; }
            if (k == "norepeat") { return 0; } // always added automatically
            throw new SidecarException("INVALID_PARAMS",
                "unknown modifier \"" + s + "\" (expected ctrl, alt, shift or win)");
        }
    }
}
