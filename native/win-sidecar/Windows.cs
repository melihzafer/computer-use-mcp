// Window enumeration (Z order, visible, non-cloaked, with a title), focus,
// minimize/restore (ShowWindow), graceful close (PostMessage WM_CLOSE) and the point lookup (WindowFromPoint
// climbed to its GA_ROOT owner). exe comes from QueryFullProcessImageNameW so
// it works for elevated processes too.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace WinSidecar
{
    internal static class Windows
    {
        private const uint WmClose = 0x0010;
        private const uint ProcessQueryLimitedInformation = 0x1000;
        private const int DwmwaCloaked = 14;
        private const int SwMinimize = 6;
        private const int SwRestore = 9;
        private const uint GaRoot = 2;

        private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetForegroundWindow(IntPtr hwnd);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int maxCount);

        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(POINT point);

        [DllImport("user32.dll")]
        private static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

        [DllImport("user32.dll")]
        private static extern int GetWindowTextLengthW(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags,
            StringBuilder exeName, ref uint size);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

        public static List<Dictionary<string, object>> ListJson()
        {
            List<Dictionary<string, object>> result = new List<Dictionary<string, object>>();
            EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                try
                {
                    if (!IsWindowVisible(hwnd))
                    {
                        return true;
                    }
                    int len = GetWindowTextLengthW(hwnd);
                    if (len <= 0)
                    {
                        return true;
                    }
                    if (IsCloaked(hwnd))
                    {
                        return true; // UWP ghosts and Windows.UI shells
                    }
                    StringBuilder sb = new StringBuilder(len + 1);
                    GetWindowTextW(hwnd, sb, sb.Capacity);
                    uint pid;
                    GetWindowThreadProcessId(hwnd, out pid);
                    Dictionary<string, object> d = new Dictionary<string, object>();
                    d["hwnd"] = hwnd.ToInt64();
                    d["title"] = sb.ToString();
                    d["pid"] = pid;
                    d["exe"] = GetProcessImage(pid);
                    result.Add(d);
                }
                catch (Exception)
                {
                    // A single bad window must not kill the enumeration.
                }
                return true;
            }, IntPtr.Zero);
            return result;
        }

        public static Dictionary<string, object> Focus(Dictionary<string, object> p)
        {
            long h = Rpc.RequireLong(p, "hwnd");
            IntPtr hwnd = new IntPtr(h);
            if (!IsWindow(hwnd))
            {
                throw new SidecarException("WINDOW_NOT_FOUND", "invalid hwnd " + h);
            }
            if (IsIconic(hwnd))
            {
                ShowWindow(hwnd, SwRestore);
            }
            if (!SetForegroundWindow(hwnd))
            {
                int err = Marshal.GetLastWin32Error();
                throw new SidecarException("FOCUS_FAILED",
                    "SetForegroundWindow failed (GetLastError=" + err + ")");
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["hwnd"] = h;
            r["focused"] = true;
            return r;
        }

        public static Dictionary<string, object> Close(Dictionary<string, object> p)
        {
            long h = Rpc.RequireLong(p, "hwnd");
            IntPtr hwnd = new IntPtr(h);
            if (!IsWindow(hwnd))
            {
                throw new SidecarException("WINDOW_NOT_FOUND", "invalid hwnd " + h);
            }
            // Graceful close: the target decides (WM_CLOSE is exactly what the
            // close box posts). No termination, no forced kill.
            if (!PostMessageW(hwnd, WmClose, IntPtr.Zero, IntPtr.Zero))
            {
                int err = Marshal.GetLastWin32Error();
                throw new SidecarException("POST_FAILED",
                    "PostMessage(WM_CLOSE) failed (GetLastError=" + err + ")");
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["hwnd"] = h;
            r["posted"] = true;
            return r;
        }

        // Minimize via ShowWindow(SW_MINIMIZE). Does not touch focus; the
        // result echoes the requested state so the host can tell it worked.
        public static Dictionary<string, object> Minimize(Dictionary<string, object> p)
        {
            long h = Rpc.RequireLong(p, "hwnd");
            IntPtr hwnd = RequireWindow(h);
            // ShowWindow's return value is the PREVIOUS visibility, not success,
            // so verify the outcome instead of trusting it.
            ShowWindow(hwnd, SwMinimize);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["hwnd"] = h;
            r["minimized"] = IsIconic(hwnd);
            return r;
        }

        // Restore a minimized or maximized window via ShowWindow(SW_RESTORE).
        // Like Minimize it never steals the foreground (use windows.focus).
        public static Dictionary<string, object> Restore(Dictionary<string, object> p)
        {
            long h = Rpc.RequireLong(p, "hwnd");
            IntPtr hwnd = RequireWindow(h);
            ShowWindow(hwnd, SwRestore);
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["hwnd"] = h;
            r["restored"] = !IsIconic(hwnd);
            return r;
        }

        // The top-level window under a physical screen point (M4.4).
        // WindowFromPoint hits the immediate child window, so climb to the
        // GA_ROOT owner and attribute the point to the application window;
        // the identity (exe) is what the allowlist gate checks. A point over
        // the desktop or a dead handle is {found:false}, never an error —
        // the host's allowlist fails closed on it either way.
        public static Dictionary<string, object> AtPoint(Dictionary<string, object> p)
        {
            int x = Rpc.RequireInt(p, "x");
            int y = Rpc.RequireInt(p, "y");
            POINT pt = new POINT();
            pt.X = x;
            pt.Y = y;
            IntPtr hwnd = WindowFromPoint(pt);
            if (hwnd == IntPtr.Zero)
            {
                return PointNotFound();
            }
            IntPtr root = GetAncestor(hwnd, GaRoot);
            if (root != IntPtr.Zero)
            {
                hwnd = root;
            }
            if (!IsWindow(hwnd))
            {
                return PointNotFound();
            }
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            StringBuilder sb = new StringBuilder(512);
            GetWindowTextW(hwnd, sb, sb.Capacity);
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["found"] = true;
            d["hwnd"] = hwnd.ToInt64();
            d["title"] = sb.ToString();
            d["pid"] = pid;
            d["exe"] = GetProcessImage(pid);
            return d;
        }

        // ---- internals -------------------------------------------------------

        private static IntPtr RequireWindow(long h)
        {
            IntPtr hwnd = new IntPtr(h);
            if (!IsWindow(hwnd))
            {
                throw new SidecarException("WINDOW_NOT_FOUND", "invalid hwnd " + h);
            }
            return hwnd;
        }

        private static Dictionary<string, object> PointNotFound()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["found"] = false;
            return d;
        }

        private static bool IsCloaked(IntPtr hwnd)
        {
            try
            {
                int cloaked;
                if (DwmGetWindowAttribute(hwnd, DwmwaCloaked, out cloaked, 4) == 0)
                {
                    return cloaked != 0;
                }
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            return false;
        }

        private static string GetProcessImage(uint pid)
        {
            if (pid == 0)
            {
                return null;
            }
            IntPtr h = OpenProcess(ProcessQueryLimitedInformation, false, pid);
            if (h == IntPtr.Zero)
            {
                return null;
            }
            try
            {
                StringBuilder sb = new StringBuilder(1024);
                uint size = (uint)sb.Capacity;
                if (QueryFullProcessImageNameW(h, 0, sb, ref size))
                {
                    return sb.ToString(0, (int)size);
                }
            }
            finally
            {
                CloseHandle(h);
            }
            return null;
        }
    }
}
