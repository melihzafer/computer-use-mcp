// Monitor enumeration via EnumDisplayMonitors/GetMonitorInfoW and virtual-screen
// helpers. Must run after Dpi.Initialize(): rects are physical pixels.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace WinSidecar
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    internal sealed class MonitorItem
    {
        public IntPtr Handle;
        public string Device;
        public RECT Rect;
        public bool Primary;
        public int Dpi;
    }

    internal static class Displays
    {
        private const uint MonitorInfoFPrimary = 1;

        private const int SmXVirtualScreen = 76;
        private const int SmYVirtualScreen = 77;
        private const int SmCxVirtualScreen = 78;
        private const int SmCyVirtualScreen = 79;

        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT rect, IntPtr data);

        [DllImport("user32.dll")]
        private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFOEXW info);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int index);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct MONITORINFOEXW
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        public static List<MonitorItem> Enumerate()
        {
            List<MonitorItem> list = new List<MonitorItem>();
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero,
                delegate(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT rect, IntPtr data)
                {
                    MonitorItem item = new MonitorItem();
                    item.Handle = hMonitor;
                    MONITORINFOEXW info = new MONITORINFOEXW();
                    info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEXW));
                    if (GetMonitorInfoW(hMonitor, ref info))
                    {
                        item.Rect = info.rcMonitor;
                        item.Primary = (info.dwFlags & MonitorInfoFPrimary) != 0;
                        item.Device = info.szDevice == null ? "" : info.szDevice;
                        item.Dpi = Dpi.GetMonitorDpi(hMonitor, item.Device);
                    }
                    else
                    {
                        item.Rect = rect;
                        item.Primary = false;
                        item.Device = "";
                        item.Dpi = Dpi.GetSystemDpi();
                    }
                    list.Add(item);
                    return true;
                }, IntPtr.Zero);
            return list;
        }

        public static List<Dictionary<string, object>> ListJson()
        {
            List<Dictionary<string, object>> result = new List<Dictionary<string, object>>();
            foreach (MonitorItem m in Enumerate())
            {
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["id"] = m.Handle.ToInt64();
                d["name"] = m.Device;
                d["x"] = m.Rect.Left;
                d["y"] = m.Rect.Top;
                d["width"] = m.Rect.Right - m.Rect.Left;
                d["height"] = m.Rect.Bottom - m.Rect.Top;
                d["scale"] = Math.Round(m.Dpi / 96.0, 4);
                d["primary"] = m.Primary;
                result.Add(d);
            }
            return result;
        }

        public static MonitorItem Find(long id)
        {
            foreach (MonitorItem m in Enumerate())
            {
                if (m.Handle.ToInt64() == id)
                {
                    return m;
                }
            }
            return null;
        }

        public static MonitorItem Primary()
        {
            foreach (MonitorItem m in Enumerate())
            {
                if (m.Primary)
                {
                    return m;
                }
            }
            return null;
        }

        // Bounding box of the entire (possibly negative-origin) desktop.
        public static RECT VirtualScreen()
        {
            RECT r = new RECT();
            r.Left = GetSystemMetrics(SmXVirtualScreen);
            r.Top = GetSystemMetrics(SmYVirtualScreen);
            r.Right = r.Left + GetSystemMetrics(SmCxVirtualScreen);
            r.Bottom = r.Top + GetSystemMetrics(SmCyVirtualScreen);
            return r;
        }
    }
}
