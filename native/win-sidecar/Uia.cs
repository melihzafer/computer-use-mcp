// UI Automation reads (M5a): window-tree snapshots, a poll-until-match
// waitFor and the focused element. Every UIA call runs on a one-shot MTA
// worker thread joined with a timeout, so a frozen target app can never
// wedge the stdin loop (worst case: UIA_TIMEOUT, worker left to finish in
// the background). Snapshots cost one cross-process walk: a CacheRequest
// (Name, ControlType, LocalizedControlType, BoundingRectangle, IsEnabled,
// AutomationId, ClassName, ProcessId, NativeWindowHandle; TreeScope.Subtree;
// AutomationElementMode.Full; control view) is active during FindAll and all
// per-element data is read from the cache afterwards. The sidecar's own
// process and its console window are excluded from the element list.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace WinSidecar
{
    internal static class Uia
    {
        private const int DefaultSnapshotTimeoutMs = 15000;
        private const int DefaultWaitTimeoutMs = 10000;
        private const int DefaultFocusedTimeoutMs = 10000;
        private const int DefaultMaxElements = 200;
        private const int WaitGraceMs = 2000; // join slack beyond the poll deadline
        private const int PollIntervalMs = 250;

        private static readonly int OwnPid = Process.GetCurrentProcess().Id;
        private static readonly object TypeMapLock = new object();
        private static Dictionary<string, ControlType> _typeByName; // case-insensitive
        private static Dictionary<int, ControlType> _typeById;
        private static Dictionary<int, string> _typeNamesById;

        // ---- P/Invoke (self-contained, like Windows.cs) -----------------------

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetConsoleWindow();

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hwnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextW(IntPtr hwnd, StringBuilder text, int maxCount);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

        // ---- protocol methods -------------------------------------------------

        // snapshot {hwnd?, maxElements?, controlTypes?, query?, timeoutMs?}
        public static Dictionary<string, object> Snapshot(Dictionary<string, object> p)
        {
            long? hwndParam = Rpc.GetOptionalLong(p, "hwnd");
            int maxElements = Rpc.GetInt(p, "maxElements", DefaultMaxElements);
            if (maxElements <= 0)
            {
                throw new SidecarException("INVALID_PARAMS", "\"maxElements\" must be a positive number");
            }
            HashSet<int> controlTypes = ParseControlTypes(Rpc.GetField(p, "controlTypes", null));
            QuerySpec query = ParseQuery(Rpc.GetDict(p, "query"));
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultSnapshotTimeoutMs), 1000, 120000);

            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("uia.snapshot", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs,
                delegate { DoSnapshot(hwndParam, maxElements, controlTypes, query, result); });
            return result;
        }

        // waitFor {query, timeoutMs?, hwnd?} -> {found, matchName, hwnd}
        public static Dictionary<string, object> WaitFor(Dictionary<string, object> p)
        {
            QuerySpec q = ParseQuery(Rpc.GetDict(p, "query"));
            if (q == null)
            {
                throw new SidecarException("INVALID_PARAMS", "uia.waitFor requires a \"query\" object");
            }
            long? hwndParam = Rpc.GetOptionalLong(p, "hwnd");
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultWaitTimeoutMs), 100, 600000);

            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("uia.waitFor", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs + WaitGraceMs,
                delegate { DoWaitFor(hwndParam, q, timeoutMs, result); });
            return result;
        }

        // focused {timeoutMs?} -> {found, element} in the snapshot element shape
        public static Dictionary<string, object> Focused(Dictionary<string, object> p)
        {
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultFocusedTimeoutMs), 1000, 60000);
            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("uia.focused", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs,
                delegate { DoFocused(result); });
            return result;
        }

        // ---- snapshot ---------------------------------------------------------

        private static void DoSnapshot(long? hwndParam, int maxElements, HashSet<int> controlTypes,
            QuerySpec query, Dictionary<string, object> result)
        {
            Stopwatch sw = Stopwatch.StartNew();
            IntPtr rootHwnd;
            AutomationElement root = SnapshotRoot(hwndParam, out rootHwnd);

            CacheRequest cr = NewSnapshotCacheRequest();
            AutomationElementCollection col;
            using (cr.Activate())
            {
                col = root.FindAll(TreeScope.Subtree, Condition.TrueCondition);
            }

            IntPtr console = GetConsoleWindow();
            int consoleId = console == IntPtr.Zero ? 0 : console.ToInt32();

            List<Dictionary<string, object>> elements = new List<Dictionary<string, object>>(col.Count);
            int matched = 0;
            foreach (AutomationElement e in col)
            {
                AutomationElement.AutomationElementInformation info = e.Cached;
                if (info.ProcessId == OwnPid)
                {
                    continue; // the sidecar's own process
                }
                if (consoleId != 0 && info.NativeWindowHandle == consoleId)
                {
                    continue; // the console window this sidecar is attached to
                }
                if (controlTypes != null && !controlTypes.Contains(info.ControlType.Id))
                {
                    continue;
                }
                if (query != null && !MatchesQuery(info, query))
                {
                    continue;
                }
                matched++;
                if (elements.Count >= maxElements)
                {
                    continue; // cap strictly after filtering
                }
                elements.Add(ElementJson(e, info));
            }

            Dictionary<string, object> rootInfo = new Dictionary<string, object>();
            string rootName = null;
            try { rootName = root.Current.Name; }
            catch (Exception) { }
            rootInfo["hwnd"] = rootHwnd.ToInt64();
            rootInfo["title"] = WindowTitle(rootHwnd);
            rootInfo["name"] = rootName == null ? "" : rootName;
            rootInfo["pid"] = WindowPid(rootHwnd);

            result["root"] = rootInfo;
            result["elements"] = elements;
            result["count"] = elements.Count;
            result["matched"] = matched;
            result["truncated"] = matched > elements.Count;
            result["elapsedMs"] = sw.ElapsedMilliseconds;
        }

        // Resolves the snapshot root: the given hwnd, else the foreground
        // window, else (rare, e.g. no foreground or FromHandle refused) the
        // desktop element with hwnd 0.
        private static AutomationElement SnapshotRoot(long? hwndParam, out IntPtr rootHwnd)
        {
            if (hwndParam.HasValue)
            {
                IntPtr h = new IntPtr(hwndParam.Value);
                if (!IsWindow(h))
                {
                    throw new SidecarException("WINDOW_NOT_FOUND", "invalid hwnd " + hwndParam.Value);
                }
                AutomationElement el = AutomationElement.FromHandle(h);
                if (el == null)
                {
                    throw new SidecarException("UIA_ERROR",
                        "AutomationElement.FromHandle returned null for hwnd " + hwndParam.Value);
                }
                rootHwnd = h;
                return el;
            }
            IntPtr fg = GetForegroundWindow();
            AutomationElement root = fg == IntPtr.Zero ? null : AutomationElement.FromHandle(fg);
            if (root == null)
            {
                root = AutomationElement.RootElement;
                fg = IntPtr.Zero;
            }
            rootHwnd = fg;
            return root;
        }

        private static CacheRequest NewSnapshotCacheRequest()
        {
            CacheRequest cr = new CacheRequest();
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.LocalizedControlTypeProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty);
            cr.Add(AutomationElement.IsEnabledProperty);
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.ClassNameProperty);
            cr.Add(AutomationElement.ProcessIdProperty);
            cr.Add(AutomationElement.NativeWindowHandleProperty);
            cr.TreeScope = TreeScope.Subtree;
            cr.AutomationElementMode = AutomationElementMode.Full;
            cr.TreeFilter = Automation.ControlViewCondition;
            return cr;
        }

        // ---- focused -----------------------------------------------------------

        private static void DoFocused(Dictionary<string, object> result)
        {
            AutomationElement f = AutomationElement.FocusedElement;
            if (f == null)
            {
                result["found"] = false;
                result["element"] = null;
                return;
            }
            result["found"] = true;
            result["element"] = ElementJson(f, f.Current);
        }

        // ---- waitFor -------------------------------------------------------------

        private static void DoWaitFor(long? hwndParam, QuerySpec q, long deadlineMs,
            Dictionary<string, object> result)
        {
            AutomationElement root = WaitForRoot(hwndParam);
            Condition cond = BuildCondition(q);
            bool scan = q.NameContains != null; // substrings are not expressible as a PropertyCondition
            CacheRequest scanCr = null;
            if (scan)
            {
                scanCr = new CacheRequest();
                scanCr.Add(AutomationElement.NameProperty);
                scanCr.Add(AutomationElement.NativeWindowHandleProperty);
                scanCr.TreeScope = TreeScope.Subtree;
                scanCr.AutomationElementMode = AutomationElementMode.Full;
                scanCr.TreeFilter = Automation.ControlViewCondition;
            }

            Stopwatch sw = Stopwatch.StartNew();
            while (true)
            {
                try
                {
                    if (!scan)
                    {
                        AutomationElement el = root.FindFirst(TreeScope.Subtree, cond);
                        if (el != null)
                        {
                            Found(result, el.Current.Name, el.Current.NativeWindowHandle);
                            return;
                        }
                    }
                    else
                    {
                        AutomationElementCollection col;
                        using (scanCr.Activate())
                        {
                            col = root.FindAll(TreeScope.Subtree, cond);
                        }
                        foreach (AutomationElement el in col)
                        {
                            string n = el.Cached.Name;
                            if (n != null && n.IndexOf(q.NameContains, StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                Found(result, n, el.Cached.NativeWindowHandle);
                                return;
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    // One dead app mid-search must not kill the whole wait.
                    Rpc.Log("uia.waitFor: poll failed: " + ex.GetType().Name + ": " + ex.Message);
                }
                long remaining = deadlineMs - sw.ElapsedMilliseconds;
                if (remaining <= 0)
                {
                    break;
                }
                Thread.Sleep((int)Math.Min(PollIntervalMs, remaining));
            }
            NotFound(result);
        }

        private static AutomationElement WaitForRoot(long? hwndParam)
        {
            if (hwndParam.HasValue)
            {
                IntPtr h = new IntPtr(hwndParam.Value);
                if (!IsWindow(h))
                {
                    throw new SidecarException("WINDOW_NOT_FOUND", "invalid hwnd " + hwndParam.Value);
                }
                AutomationElement el = AutomationElement.FromHandle(h);
                if (el == null)
                {
                    throw new SidecarException("UIA_ERROR",
                        "AutomationElement.FromHandle returned null for hwnd " + hwndParam.Value);
                }
                return el;
            }
            return AutomationElement.RootElement;
        }

        private static void Found(Dictionary<string, object> result, string name, int nativeWindowHandle)
        {
            result["found"] = true;
            result["matchName"] = name == null ? "" : name;
            result["hwnd"] = (long)nativeWindowHandle;
        }

        private static void NotFound(Dictionary<string, object> result)
        {
            result["found"] = false;
            result["matchName"] = null;
            result["hwnd"] = null;
        }

        // ---- query / control-type parsing ---------------------------------------

        private sealed class QuerySpec
        {
            public string Name;          // exact match
            public string NameContains;  // case-insensitive substring
            public string AutomationId;
            public string ClassName;
            public int? ControlTypeId;
        }

        // query: {name?, nameContains?, automationId?, className?, controlType?}
        // Unknown fields are rejected; at least one field is required.
        private static QuerySpec ParseQuery(Dictionary<string, object> q)
        {
            if (q == null)
            {
                return null;
            }
            QuerySpec spec = new QuerySpec();
            foreach (KeyValuePair<string, object> kv in q)
            {
                if (kv.Key == "name")
                {
                    spec.Name = Rpc.RequireString(q, "name");
                }
                else if (kv.Key == "nameContains")
                {
                    spec.NameContains = Rpc.RequireString(q, "nameContains");
                }
                else if (kv.Key == "automationId")
                {
                    spec.AutomationId = Rpc.RequireString(q, "automationId");
                }
                else if (kv.Key == "className")
                {
                    spec.ClassName = Rpc.RequireString(q, "className");
                }
                else if (kv.Key == "controlType")
                {
                    spec.ControlTypeId = ParseControlTypeValue(kv.Value);
                }
                else
                {
                    throw new SidecarException("INVALID_PARAMS",
                        "unknown query field \"" + kv.Key
                        + "\" (expected name, nameContains, automationId, className or controlType)");
                }
            }
            if (spec.Name == null && spec.NameContains == null && spec.AutomationId == null
                && spec.ClassName == null && !spec.ControlTypeId.HasValue)
            {
                throw new SidecarException("INVALID_PARAMS",
                    "query must set at least one of name, nameContains, automationId, className, controlType");
            }
            return spec;
        }

        private static bool MatchesQuery(AutomationElement.AutomationElementInformation info, QuerySpec q)
        {
            if (q.Name != null && info.Name != q.Name)
            {
                return false;
            }
            if (q.AutomationId != null && info.AutomationId != q.AutomationId)
            {
                return false;
            }
            if (q.ClassName != null && info.ClassName != q.ClassName)
            {
                return false;
            }
            if (q.ControlTypeId.HasValue && info.ControlType.Id != q.ControlTypeId.Value)
            {
                return false;
            }
            if (q.NameContains != null)
            {
                string n = info.Name;
                if (n == null || n.IndexOf(q.NameContains, StringComparison.OrdinalIgnoreCase) < 0)
                {
                    return false;
                }
            }
            return true;
        }

        // Turns the exact-match terms into a UIA Condition. nameContains is
        // handled separately by scanning FindAll results; a query of only
        // nameContains matches everything and lets the scan do the work.
        private static Condition BuildCondition(QuerySpec q)
        {
            List<Condition> terms = new List<Condition>();
            if (q.Name != null)
            {
                terms.Add(new PropertyCondition(AutomationElement.NameProperty, q.Name));
            }
            if (q.AutomationId != null)
            {
                terms.Add(new PropertyCondition(AutomationElement.AutomationIdProperty, q.AutomationId));
            }
            if (q.ClassName != null)
            {
                terms.Add(new PropertyCondition(AutomationElement.ClassNameProperty, q.ClassName));
            }
            if (q.ControlTypeId.HasValue)
            {
                terms.Add(new PropertyCondition(AutomationElement.ControlTypeProperty,
                    ControlTypeById(q.ControlTypeId.Value)));
            }
            if (terms.Count == 0)
            {
                return Condition.TrueCondition;
            }
            if (terms.Count == 1)
            {
                return terms[0];
            }
            return new AndCondition(terms.ToArray());
        }

        // controlTypes: ["Button","Edit"] | "Button,Edit" | numeric ids; null = no filter.
        // JavaScriptSerializer hands nested arrays back as ArrayList, not
        // object[], so enumerate any IEnumerable except strings.
        private static HashSet<int> ParseControlTypes(object v)
        {
            if (v == null)
            {
                return null;
            }
            List<object> items = new List<object>();
            string s = v as string;
            if (s != null)
            {
                string[] parts = s.Split(',');
                for (int i = 0; i < parts.Length; i++)
                {
                    string piece = parts[i].Trim();
                    if (piece.Length > 0)
                    {
                        items.Add(piece);
                    }
                }
            }
            else
            {
                System.Collections.IEnumerable en = v as System.Collections.IEnumerable;
                if (en != null)
                {
                    foreach (object item in en)
                    {
                        items.Add(item);
                    }
                }
                else
                {
                    items.Add(v);
                }
            }
            HashSet<int> ids = new HashSet<int>();
            foreach (object item in items)
            {
                ids.Add(ParseControlTypeValue(item));
            }
            if (ids.Count == 0)
            {
                throw new SidecarException("INVALID_PARAMS", "\"controlTypes\" must not be empty");
            }
            return ids;
        }

        // One control type by name (case-insensitive, e.g. "button") or by
        // numeric UIA ControlType id. Returns the id.
        private static int ParseControlTypeValue(object v)
        {
            EnsureTypeMaps();
            string s = v as string;
            if (s != null)
            {
                string t = s.Trim();
                if (t.Length == 0)
                {
                    throw new SidecarException("INVALID_PARAMS", "control type must not be an empty string");
                }
                ControlType ct;
                if (_typeByName.TryGetValue(t, out ct))
                {
                    return ct.Id;
                }
                throw new SidecarException("INVALID_PARAMS",
                    "unknown control type \"" + s + "\" (expected a ControlType name such as "
                    + "Button, Edit, Text or Window)");
            }
            int id;
            try
            {
                id = Convert.ToInt32(v, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                throw new SidecarException("INVALID_PARAMS",
                    "control type must be a ControlType name or a numeric id, got " + v);
            }
            if (!_typeNamesById.ContainsKey(id))
            {
                throw new SidecarException("INVALID_PARAMS", "unknown control type id " + id);
            }
            return id;
        }

        private static ControlType ControlTypeById(int id)
        {
            EnsureTypeMaps();
            ControlType ct;
            if (_typeById.TryGetValue(id, out ct))
            {
                return ct;
            }
            throw new SidecarException("INVALID_PARAMS", "unknown control type id " + id);
        }

        private static string TypeNameById(int id)
        {
            EnsureTypeMaps();
            string name;
            if (_typeNamesById.TryGetValue(id, out name))
            {
                return name;
            }
            return "Unknown" + id;
        }

        // ControlType exposes its named values (Button, Edit, ...) as public
        // static FIELDS; reflect them once into lookup maps.
        private static void EnsureTypeMaps()
        {
            if (_typeByName != null)
            {
                return;
            }
            lock (TypeMapLock)
            {
                if (_typeByName != null)
                {
                    return;
                }
                Dictionary<string, ControlType> byName =
                    new Dictionary<string, ControlType>(StringComparer.OrdinalIgnoreCase);
                Dictionary<int, ControlType> byId = new Dictionary<int, ControlType>();
                Dictionary<int, string> namesById = new Dictionary<int, string>();
                FieldInfo[] fields = typeof(ControlType).GetFields(BindingFlags.Public | BindingFlags.Static);
                foreach (FieldInfo f in fields)
                {
                    if (f.FieldType != typeof(ControlType))
                    {
                        continue;
                    }
                    ControlType v = f.GetValue(null) as ControlType;
                    if (v == null)
                    {
                        continue;
                    }
                    byName[f.Name] = v;
                    byId[v.Id] = v;
                    namesById[v.Id] = f.Name;
                }
                _typeByName = byName;
                _typeById = byId;
                _typeNamesById = namesById;
            }
        }

        // ---- element json ---------------------------------------------------------

        // Same shape for cached (snapshot) and live (focused) elements:
        // {runtimeId,name,controlType,localizedControlType,automationId,
        //  bounds:{x,y,width,height}|null,enabled,hwnd}
        private static Dictionary<string, object> ElementJson(AutomationElement e,
            AutomationElement.AutomationElementInformation info)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            int[] rid = null;
            try { rid = e.GetRuntimeId(); }
            catch (Exception) { }
            d["runtimeId"] = rid;
            d["name"] = info.Name == null ? "" : info.Name;
            d["controlType"] = TypeNameById(info.ControlType.Id);
            d["localizedControlType"] = info.LocalizedControlType == null ? "" : info.LocalizedControlType;
            d["automationId"] = info.AutomationId == null ? "" : info.AutomationId;
            System.Windows.Rect rect = info.BoundingRectangle;
            if (rect.IsEmpty)
            {
                d["bounds"] = null;
            }
            else
            {
                Dictionary<string, object> b = new Dictionary<string, object>();
                b["x"] = (int)Math.Round(rect.X);
                b["y"] = (int)Math.Round(rect.Y);
                b["width"] = (int)Math.Round(rect.Width);
                b["height"] = (int)Math.Round(rect.Height);
                d["bounds"] = b;
            }
            d["enabled"] = info.IsEnabled;
            d["hwnd"] = (long)info.NativeWindowHandle;
            return d;
        }

        // ---- window helpers ---------------------------------------------------------

        private static string WindowTitle(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero)
            {
                return "";
            }
            StringBuilder sb = new StringBuilder(512);
            GetWindowTextW(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static long WindowPid(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero)
            {
                return 0;
            }
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            return (long)pid;
        }

        // ---- MTA worker with a hard join timeout -------------------------------------

        // Runs the job on a fresh MTA background thread and joins it with
        // timeoutMs. On a join miss the caller gets timeoutCode and the worker
        // is left to finish (and die) in the background. A SidecarException from
        // the worker is rethrown verbatim; anything else becomes errorCode with
        // the exact CLR type and message.
        private static void RunOnMta(string what, string timeoutCode, string errorCode,
            int joinTimeoutMs, Action job)
        {
            Exception[] captured = new Exception[1];
            Thread t = new Thread((ThreadStart)delegate
            {
                try { job(); }
                catch (Exception ex) { captured[0] = ex; }
            });
            t.IsBackground = true;
            t.Name = "win-sidecar " + what;
            try { t.SetApartmentState(ApartmentState.MTA); }
            catch (Exception) { } // MTA is the default for new threads anyway
            t.Start();
            if (!t.Join(joinTimeoutMs))
            {
                throw new SidecarException(timeoutCode,
                    what + " did not complete within " + joinTimeoutMs + " ms; the worker is still running");
            }
            Exception workerError = captured[0];
            if (workerError is SidecarException)
            {
                throw workerError;
            }
            if (workerError != null)
            {
                throw new SidecarException(errorCode, workerError.GetType().Name + ": " + workerError.Message);
            }
        }

        private static int ClampTimeout(int requested, int min, int max)
        {
            if (requested < min)
            {
                return min;
            }
            if (requested > max)
            {
                return max;
            }
            return requested;
        }
    }
}
