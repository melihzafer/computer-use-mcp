// DPI awareness: per-monitor-v2 first, then per-monitor (shcore), then system.
// Per-monitor DPI lookup: GetDpiForMonitor (shcore) with a device-caps fallback.
// After initialization all coordinates in this process are physical pixels.

using System;
using System.Runtime.InteropServices;

namespace WinSidecar
{
    internal static class Dpi
    {
        // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        private static readonly IntPtr PerMonitorAwareV2 = new IntPtr(-4);

        // PROCESS_PER_MONITOR_DPI_AWARE
        private const int PerMonitorAware = 2;

        // GetDeviceCaps index for logical pixels per inch.
        private const int LogPixelsX = 88;

        // MONITOR_DPI_TYPE.MONITOR_DPI_EFFECTIVE
        private const int MonitorDpiEffective = 0;

        public static string AwarenessMode = "none";

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int value);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDPIAware();

        [DllImport("shcore.dll")]
        private static extern int GetDpiForMonitor(IntPtr hMonitor, int dpiType, out uint dpiX, out uint dpiY);

        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);

        [DllImport("gdi32.dll")]
        private static extern int GetDeviceCaps(IntPtr hdc, int index);

        [DllImport("gdi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateDCW(string driver, string device, string output, IntPtr initData);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteDC(IntPtr hdc);

        public static void Initialize()
        {
            // Win10 1703+ (user32, so no shcore dependency).
            try
            {
                if (SetProcessDpiAwarenessContext(PerMonitorAwareV2))
                {
                    AwarenessMode = "per-monitor-v2";
                    return;
                }
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }

            // Win 8.1+ via shcore.
            try
            {
                if (SetProcessDpiAwareness(PerMonitorAware) == 0)
                {
                    AwarenessMode = "per-monitor";
                    return;
                }
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }

            // Vista+ baseline: at least refuse DPI virtualization.
            try
            {
                if (SetProcessDPIAware())
                {
                    AwarenessMode = "system";
                }
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
        }

        // Effective DPI for one monitor; falls back to device caps (system DPI)
        // when the per-monitor APIs are missing (pre-8.1: one scale anyway).
        public static int GetMonitorDpi(IntPtr hMonitor, string deviceName)
        {
            try
            {
                uint dpiX, dpiY;
                if (GetDpiForMonitor(hMonitor, MonitorDpiEffective, out dpiX, out dpiY) == 0 && dpiX > 0)
                {
                    return (int)dpiX;
                }
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }

            if (deviceName != null && deviceName.Length > 0)
            {
                IntPtr hdc = IntPtr.Zero;
                try
                {
                    hdc = CreateDCW(null, deviceName, null, IntPtr.Zero);
                    if (hdc != IntPtr.Zero)
                    {
                        int dpi = GetDeviceCaps(hdc, LogPixelsX);
                        if (dpi > 0)
                        {
                            return dpi;
                        }
                    }
                }
                finally
                {
                    if (hdc != IntPtr.Zero)
                    {
                        DeleteDC(hdc);
                    }
                }
            }
            return GetSystemDpi();
        }

        public static int GetSystemDpi()
        {
            IntPtr hdc = GetDC(IntPtr.Zero);
            if (hdc == IntPtr.Zero)
            {
                return 96;
            }
            try
            {
                int dpi = GetDeviceCaps(hdc, LogPixelsX);
                return dpi > 0 ? dpi : 96;
            }
            finally
            {
                ReleaseDC(IntPtr.Zero, hdc);
            }
        }
    }
}
