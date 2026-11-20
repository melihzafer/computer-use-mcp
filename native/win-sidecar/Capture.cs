// Screen capture: BitBlt with CAPTUREBLT|SRCCOPY from the virtual-screen DC into
// a compatible bitmap, wrapped by System.Drawing and saved as PNG (base64).
// Region coordinates are absolute virtual-screen pixels, clipped to the display.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

namespace WinSidecar
{
    internal static class Capture
    {
        private const uint SrcCopy = 0x00CC0020;
        private const uint CaptureBlt = 0x40000000;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetDC(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern bool DeleteDC(IntPtr hdc);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int width, int height);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hObject);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern bool DeleteObject(IntPtr hObject);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern bool BitBlt(IntPtr hdcDst, int xDst, int yDst, int width, int height,
            IntPtr hdcSrc, int xSrc, int ySrc, uint rop);

        public static Dictionary<string, object> Take(Dictionary<string, object> p)
        {
            MonitorItem monitor = ResolveMonitor(p);

            int x = monitor.Rect.Left;
            int y = monitor.Rect.Top;
            int w = monitor.Rect.Right - monitor.Rect.Left;
            int h = monitor.Rect.Bottom - monitor.Rect.Top;

            Dictionary<string, object> region = Rpc.GetDict(p, "region");
            if (region != null)
            {
                int rx = Rpc.RequireInt(region, "x");
                int ry = Rpc.RequireInt(region, "y");
                int rw = Rpc.RequireInt(region, "width");
                int rh = Rpc.RequireInt(region, "height");
                if (rw <= 0 || rh <= 0)
                {
                    throw new SidecarException("INVALID_PARAMS", "region width and height must be positive");
                }
                int left = Math.Max(rx, monitor.Rect.Left);
                int top = Math.Max(ry, monitor.Rect.Top);
                int right = Math.Min(rx + rw, monitor.Rect.Right);
                int bottom = Math.Min(ry + rh, monitor.Rect.Bottom);
                if (right - left <= 0 || bottom - top <= 0)
                {
                    throw new SidecarException("REGION_OUT_OF_BOUNDS",
                        "region does not intersect the selected display");
                }
                x = left;
                y = top;
                w = right - left;
                h = bottom - top;
            }

            IntPtr screenDc = GetDC(IntPtr.Zero);
            if (screenDc == IntPtr.Zero)
            {
                throw new SidecarException("CAPTURE_FAILED", "GetDC failed, GetLastError=" + Marshal.GetLastWin32Error());
            }
            IntPtr memDc = IntPtr.Zero;
            IntPtr bitmap = IntPtr.Zero;
            try
            {
                memDc = CreateCompatibleDC(screenDc);
                if (memDc == IntPtr.Zero)
                {
                    throw new SidecarException("CAPTURE_FAILED",
                        "CreateCompatibleDC failed, GetLastError=" + Marshal.GetLastWin32Error());
                }
                bitmap = CreateCompatibleBitmap(screenDc, w, h);
                if (bitmap == IntPtr.Zero)
                {
                    throw new SidecarException("CAPTURE_FAILED",
                        "CreateCompatibleBitmap failed, GetLastError=" + Marshal.GetLastWin32Error());
                }
                IntPtr old = SelectObject(memDc, bitmap);
                // CAPTUREBLT includes layered windows; SRCCOPY copies pixels.
                if (!BitBlt(memDc, 0, 0, w, h, screenDc, x, y, SrcCopy | CaptureBlt))
                {
                    throw new SidecarException("CAPTURE_FAILED",
                        "BitBlt failed, GetLastError=" + Marshal.GetLastWin32Error());
                }
                SelectObject(memDc, old);

                string pngBase64;
                using (Bitmap img = Image.FromHbitmap(bitmap))
                using (MemoryStream ms = new MemoryStream())
                {
                    img.Save(ms, ImageFormat.Png);
                    pngBase64 = Convert.ToBase64String(ms.ToArray());
                }

                Dictionary<string, object> origin = new Dictionary<string, object>();
                origin["x"] = x;
                origin["y"] = y;

                Dictionary<string, object> r = new Dictionary<string, object>();
                r["width"] = w;
                r["height"] = h;
                r["origin"] = origin;
                r["scale"] = Math.Round(monitor.Dpi / 96.0, 4);
                r["displayId"] = monitor.Handle.ToInt64();
                r["pngBase64"] = pngBase64;
                return r;
            }
            finally
            {
                if (bitmap != IntPtr.Zero)
                {
                    DeleteObject(bitmap);
                }
                if (memDc != IntPtr.Zero)
                {
                    DeleteDC(memDc);
                }
                ReleaseDC(IntPtr.Zero, screenDc);
            }
        }

        private static MonitorItem ResolveMonitor(Dictionary<string, object> p)
        {
            long? displayId = Rpc.GetOptionalLong(p, "displayId");
            if (displayId.HasValue)
            {
                MonitorItem m = Displays.Find(displayId.Value);
                if (m == null)
                {
                    throw new SidecarException("DISPLAY_NOT_FOUND", "no display with id " + displayId.Value);
                }
                return m;
            }
            MonitorItem primary = Displays.Primary();
            if (primary == null)
            {
                throw new SidecarException("DISPLAY_NOT_FOUND", "no primary display found");
            }
            return primary;
        }
    }
}
