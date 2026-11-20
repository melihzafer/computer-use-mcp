// NDJSON protocol: request parsing, response/event serialization, and
// thread-safe stdout writes (the hotkey loop thread also writes event lines).
// JSON via System.Web.Script.Serialization.JavaScriptSerializer (System.Web.Extensions).

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace WinSidecar
{
    // Protocol-level failure with a machine-readable error code.
    internal sealed class SidecarException : Exception
    {
        private readonly string _code;

        public string Code
        {
            get { return _code; }
        }

        public SidecarException(string code, string message) : base(message)
        {
            _code = code;
        }
    }

    internal static class Rpc
    {
        private static readonly object OutLock = new object();
        private static readonly object ErrLock = new object();
        private static readonly JavaScriptSerializer Json = CreateSerializer();

        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer s = new JavaScriptSerializer();
            // Base64 PNG payloads can exceed the default 2 MB JSON limit.
            s.MaxJsonLength = int.MaxValue;
            return s;
        }

        // ---- parsing ---------------------------------------------------------

        public static Dictionary<string, object> ParseObject(string line)
        {
            Dictionary<string, object> obj;
            try
            {
                obj = Json.Deserialize<Dictionary<string, object>>(line);
            }
            catch (Exception ex)
            {
                throw new SidecarException("PARSE_ERROR", "invalid JSON: " + ex.Message);
            }
            if (obj == null)
            {
                throw new SidecarException("PARSE_ERROR", "request must be a JSON object");
            }
            return obj;
        }

        // ---- serialization ---------------------------------------------------

        public static string Serialize(object o)
        {
            return EscapeNonAscii(Json.Serialize(o));
        }

        // JavaScriptSerializer emits non-ASCII characters verbatim. Escaping them
        // keeps every output line pure ASCII, so responses never depend on the
        // console code page and survive any pipe decoding.
        private static string EscapeNonAscii(string s)
        {
            if (s == null)
            {
                return s;
            }
            int i;
            for (i = 0; i < s.Length; i++)
            {
                if (s[i] >= '\u0080')
                {
                    break;
                }
            }
            if (i == s.Length)
            {
                return s; // pure ASCII fast path
            }
            StringBuilder sb = new StringBuilder(s.Length + 32);
            for (int j = 0; j < s.Length; j++)
            {
                char c = s[j];
                if (c < '\u0080')
                {
                    sb.Append(c);
                }
                else
                {
                    sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                }
            }
            return sb.ToString();
        }

        // ---- responses / events ----------------------------------------------

        public static void WriteOk(object id, object result)
        {
            Dictionary<string, object> resp = new Dictionary<string, object>();
            resp["id"] = id;
            resp["ok"] = true;
            resp["result"] = result;
            WriteLine(Serialize(resp));
        }

        public static void WriteError(object id, string code, string message)
        {
            Dictionary<string, object> err = new Dictionary<string, object>();
            err["code"] = code;
            err["message"] = message == null ? "" : message;
            Dictionary<string, object> resp = new Dictionary<string, object>();
            resp["id"] = id;
            resp["ok"] = false;
            resp["error"] = err;
            WriteLine(Serialize(resp));
        }

        // e.g. {"event":"hotkey","id":3}
        public static void WriteEvent(string name, Dictionary<string, object> data)
        {
            Dictionary<string, object> ev = new Dictionary<string, object>();
            ev["event"] = name;
            if (data != null)
            {
                foreach (KeyValuePair<string, object> kv in data)
                {
                    ev[kv.Key] = kv.Value;
                }
            }
            WriteLine(Serialize(ev));
        }

        private static void WriteLine(string s)
        {
            lock (OutLock)
            {
                try
                {
                    Console.Out.WriteLine(s);
                    Console.Out.Flush();
                }
                catch (ObjectDisposedException) { }
                catch (IOException) { }
            }
        }

        // Diagnostics go to stderr so stdout stays protocol-clean.
        public static void Log(string s)
        {
            lock (ErrLock)
            {
                try
                {
                    Console.Error.WriteLine(s);
                    Console.Error.Flush();
                }
                catch (Exception) { }
            }
        }

        // ---- param accessors --------------------------------------------------

        public static object GetField(Dictionary<string, object> o, string key, object fallback)
        {
            if (o == null)
            {
                return fallback;
            }
            object v;
            if (o.TryGetValue(key, out v))
            {
                return v;
            }
            return fallback;
        }

        public static Dictionary<string, object> GetDict(Dictionary<string, object> o, string key)
        {
            return GetField(o, key, null) as Dictionary<string, object>;
        }

        public static string GetString(Dictionary<string, object> o, string key, string fallback)
        {
            object v = GetField(o, key, null);
            if (v == null)
            {
                return fallback;
            }
            string s = v as string;
            if (s != null)
            {
                return s;
            }
            return Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        public static string RequireString(Dictionary<string, object> o, string key)
        {
            object v = GetField(o, key, null);
            if (v == null)
            {
                throw new SidecarException("INVALID_PARAMS", "missing required parameter \"" + key + "\"");
            }
            string s = v as string;
            if (s == null)
            {
                throw new SidecarException("INVALID_PARAMS", "\"" + key + "\" must be a string");
            }
            return s;
        }

        public static bool GetBool(Dictionary<string, object> o, string key, bool fallback)
        {
            object v = GetField(o, key, null);
            if (v == null)
            {
                return fallback;
            }
            if (v is bool)
            {
                return (bool)v;
            }
            try
            {
                return Convert.ToBoolean(v, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                throw new SidecarException("INVALID_PARAMS", "\"" + key + "\" must be a boolean");
            }
        }

        public static int GetInt(Dictionary<string, object> o, string key, int fallback)
        {
            object v = GetField(o, key, null);
            if (v == null)
            {
                return fallback;
            }
            try
            {
                return Convert.ToInt32(v, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                throw new SidecarException("INVALID_PARAMS", "\"" + key + "\" must be a number");
            }
        }

        public static int RequireInt(Dictionary<string, object> o, string key)
        {
            object v = GetField(o, key, null);
            if (v == null)
            {
                throw new SidecarException("INVALID_PARAMS", "missing required parameter \"" + key + "\"");
            }
            try
            {
                return Convert.ToInt32(v, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                throw new SidecarException("INVALID_PARAMS", "\"" + key + "\" must be a number");
            }
        }

        public static long RequireLong(Dictionary<string, object> o, string key)
        {
            object v = GetField(o, key, null);
            if (v == null)
            {
                throw new SidecarException("INVALID_PARAMS", "missing required parameter \"" + key + "\"");
            }
            try
            {
                return Convert.ToInt64(v, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                throw new SidecarException("INVALID_PARAMS", "\"" + key + "\" must be a number");
            }
        }

        // For optional numeric params; null when the key is absent.
        public static long? GetOptionalLong(Dictionary<string, object> o, string key)
        {
            object v = GetField(o, key, null);
            if (v == null)
            {
                return null;
            }
            try
            {
                return Convert.ToInt64(v, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                throw new SidecarException("INVALID_PARAMS", "\"" + key + "\" must be a number");
            }
        }
    }
}
