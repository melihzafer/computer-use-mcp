// WinSidecar - native Windows sidecar for the computer-use MCP server (M4.1 / WS4.1).
// Line-delimited JSON over stdin/stdout; one request per line, one response per
// line, plus asynchronous event lines (e.g. hotkey firings). See README.md.

using System;
using System.Collections.Generic;
using System.Diagnostics;

namespace WinSidecar
{
    internal static class Program
    {
        public const string Version = "0.1.0";

        private static int Main()
        {
            Dpi.Initialize();
            Rpc.Log("dpi awareness: " + Dpi.AwarenessMode);
            Hotkeys.Start();
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                HandleLine(line);
            }
            // stdin closed -> host is done. Exit; all hotkeys are released
            // automatically because the registering thread dies with the process.
            return 0;
        }

        private static void HandleLine(string raw)
        {
            if (raw == null)
            {
                return;
            }
            string line = raw.Trim();
            if (line.Length == 0)
            {
                return;
            }
            object id = null;
            try
            {
                Dictionary<string, object> req = Rpc.ParseObject(line);
                id = Rpc.GetField(req, "id", null);
                string method = Rpc.GetString(req, "method", null);
                if (method == null || method.Trim().Length == 0)
                {
                    throw new SidecarException("INVALID_REQUEST", "request must contain a string \"method\"");
                }
                Dictionary<string, object> p = Rpc.GetDict(req, "params");
                object result = Dispatch(method.Trim(), p);
                Rpc.WriteOk(id, result);
            }
            catch (SidecarException ex)
            {
                Rpc.WriteError(id, ex.Code, ex.Message);
            }
            catch (Exception ex)
            {
                Rpc.WriteError(id, "INTERNAL_ERROR", ex.GetType().Name + ": " + ex.Message);
            }
        }

        private static object Dispatch(string method, Dictionary<string, object> p)
        {
            if (method == "ping") { return Ping(); }
            if (method == "displays") { return Displays.ListJson(); }
            if (method == "capture") { return Capture.Take(p); }
            if (method == "move") { return Input.Move(p); }
            if (method == "click") { return Input.Click(p); }
            if (method == "down") { return Input.Button(p, true); }
            if (method == "up") { return Input.Button(p, false); }
            if (method == "scroll") { return Input.Scroll(p); }
            if (method == "type") { return Input.Type(p); }
            if (method == "key") { return Input.Key(p); }
            if (method == "windows.list") { return Windows.ListJson(); }
            if (method == "windows.focus") { return Windows.Focus(p); }
            if (method == "windows.close") { return Windows.Close(p); }
            if (method == "windows.minimize") { return Windows.Minimize(p); }
            if (method == "windows.restore") { return Windows.Restore(p); }
            if (method == "windowAtPoint") { return Windows.AtPoint(p); }
            if (method == "uia.snapshot") { return Uia.Snapshot(p); }
            if (method == "uia.waitFor") { return Uia.WaitFor(p); }
            if (method == "uia.focused") { return Uia.Focused(p); }
            if (method == "uia.invoke") { return Uia.Invoke(p); }
            if (method == "uia.setValue") { return Uia.SetValue(p); }
            if (method == "uia.getProperty") { return Uia.GetProperty(p); }
            if (method == "uia.focus") { return Uia.FocusElement(p); }
            if (method == "ocr.recognize") { return Ocr.Recognize(p); }
            if (method == "hotkey.register") { return Hotkeys.Register(p); }
            if (method == "hotkey.unregister") { return Hotkeys.Unregister(p); }
            throw new SidecarException("METHOD_NOT_FOUND", "unknown method \"" + method + "\"");
        }

        private static Dictionary<string, object> Ping()
        {
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["pong"] = true;
            r["pid"] = Process.GetCurrentProcess().Id;
            r["version"] = Version;
            return r;
        }
    }
}
