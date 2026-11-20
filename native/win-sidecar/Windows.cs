// Window enumeration (Z order, visible, non-cloaked, with a title), focus and
// graceful close (PostMessage WM_CLOSE). exe comes from
// QueryFullProcessImageNameW so it works for elevated processes too.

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
        private const int SwRestore = 9;

        private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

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

        // ---- internals -------------------------------------------------------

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
