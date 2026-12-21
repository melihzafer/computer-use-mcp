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
//
// Act methods (M5b): invoke / select / toggle / expand-collapse, setValue,
// getProperty and focus. Each takes a UIA runtime id (the array shape the
// element records above carry), resolves the element from the desktop root
// via FindFirst on RuntimeIdProperty and caches the resolved element for a
// few seconds so an act sequence right after a snapshot is fast. Any failure
// invalidates the cached entry; a stale cached element is re-resolved once
// before ELEMENT_NOT_FOUND, and access-denied from an elevated target maps
// to UIPI_BLOCKED.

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
        private const int DefaultActionTimeoutMs = 10000; // uia.invoke/setValue/getProperty/focus
        private const int ElementCacheTtlMs = 5000; // act methods: cached element lifetime
        private const int MaxCachedElements = 256; // crude bound; entries live for seconds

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
            try
            {
                RunOnMta("uia.waitFor", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs + WaitGraceMs,
                    delegate { DoWaitFor(hwndParam, q, timeoutMs, result); });
            }
            catch (SidecarException ex)
            {
                if (ex.Code != "UIA_TIMEOUT")
                {
                    throw;
                }
                // A poll (FindAll over a big or frozen tree) overran the whole
                // budget plus grace. The wait's contract is "found:false after
                // the budget", not an error, so answer it as one; the stuck
                // worker is a background thread and dies on its own.
                Rpc.Log("uia.waitFor: worker overran the deadline; answering found:false");
                Dictionary<string, object> notFound = new Dictionary<string, object>();
                NotFound(notFound);
                return notFound;
            }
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

        // ---- act methods (M5b) -------------------------------------------------
        // Every act method resolves the element by runtime id first (5 s
        // element cache) and never runs longer than its joined worker budget,
        // so a frozen target answers UIA_TIMEOUT instead of wedging stdin.

        // invoke {runtimeId, pattern:'Invoke'|'Select'|'Toggle'|'ExpandCollapse',
        //         expand?, timeoutMs?} -> {invoked:true, pattern, expand?}
        public static Dictionary<string, object> Invoke(Dictionary<string, object> p)
        {
            int[] rid = RequireRuntimeId(p);
            string pattern = Rpc.RequireString(p, "pattern");
            bool expand = true;
            if (pattern == "ExpandCollapse")
            {
                expand = Rpc.GetBool(p, "expand", true);
            }
            else if (pattern != "Invoke" && pattern != "Select" && pattern != "Toggle")
            {
                throw new SidecarException("INVALID_PARAMS",
                    "unknown pattern \"" + pattern + "\" (expected Invoke, Select, Toggle or ExpandCollapse)");
            }
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultActionTimeoutMs), 1000, 60000);
            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("uia.invoke", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs,
                delegate { DoInvoke(rid, pattern, expand, result); });
            return result;
        }

        // setValue {runtimeId, value, timeoutMs?} -> {value} read back via ValuePattern
        public static Dictionary<string, object> SetValue(Dictionary<string, object> p)
        {
            int[] rid = RequireRuntimeId(p);
            string value = Rpc.RequireString(p, "value");
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultActionTimeoutMs), 1000, 60000);
            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("uia.setValue", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs,
                delegate { DoSetValue(rid, value, result); });
            return result;
        }

        // getProperty {runtimeId, property, timeoutMs?} -> {property, value} with
        // value typed per property: string (name/automationId/controlType),
        // string|null (value: null when the element has no Value support),
        // bounds rect|null, boolean (enabled).
        public static Dictionary<string, object> GetProperty(Dictionary<string, object> p)
        {
            int[] rid = RequireRuntimeId(p);
            string property = Rpc.RequireString(p, "property");
            if (property != "name" && property != "value" && property != "automationId"
                && property != "controlType" && property != "bounds" && property != "enabled")
            {
                throw new SidecarException("INVALID_PARAMS",
                    "unknown property \"" + property + "\" (expected name, value, automationId, controlType, bounds or enabled)");
            }
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultActionTimeoutMs), 1000, 60000);
            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("uia.getProperty", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs,
                delegate { DoGetProperty(rid, property, result); });
            return result;
        }

        // focus {runtimeId, timeoutMs?} -> {runtimeId} of the element that
        // holds focus afterwards (SetFocus can be refused silently, so the
        // caller verifies by comparing ids).
        public static Dictionary<string, object> FocusElement(Dictionary<string, object> p)
        {
            int[] rid = RequireRuntimeId(p);
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultActionTimeoutMs), 1000, 60000);
            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("uia.focus", "UIA_TIMEOUT", "UIA_ERROR", timeoutMs,
                delegate { DoFocusElement(rid, result); });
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

        // ---- act implementation (M5b) -------------------------------------------

        private static void DoInvoke(int[] rid, string pattern, bool expand, Dictionary<string, object> result)
        {
            WithResolvedElement(rid, "invoke", delegate(AutomationElement el)
            {
                if (pattern == "Invoke")
                {
                    InvokePattern ip = (InvokePattern)CurrentPattern(el, InvokePattern.Pattern, pattern);
                    ip.Invoke();
                }
                else if (pattern == "Select")
                {
                    SelectionItemPattern sp = (SelectionItemPattern)CurrentPattern(el, SelectionItemPattern.Pattern, pattern);
                    sp.Select();
                }
                else if (pattern == "Toggle")
                {
                    TogglePattern tp = (TogglePattern)CurrentPattern(el, TogglePattern.Pattern, pattern);
                    tp.Toggle();
                }
                else
                {
                    ExpandCollapsePattern ecp =
                        (ExpandCollapsePattern)CurrentPattern(el, ExpandCollapsePattern.Pattern, pattern);
                    if (expand)
                    {
                        ecp.Expand();
                    }
                    else
                    {
                        ecp.Collapse();
                    }
                }
            });
            result["invoked"] = true;
            result["pattern"] = pattern;
            if (pattern == "ExpandCollapse")
            {
                result["expand"] = expand;
            }
        }

        private static void DoSetValue(int[] rid, string value, Dictionary<string, object> result)
        {
            WithResolvedElement(rid, "setValue", delegate(AutomationElement el)
            {
                ValuePattern vp = (ValuePattern)CurrentPattern(el, ValuePattern.Pattern, "Value");
                vp.SetValue(value);
                // Read back what the element reports: targets may coerce or
                // refuse the input, and the honest post-state is the answer.
                string current = vp.Current.Value;
                result["value"] = current == null ? "" : current;
            });
        }

        private static void DoGetProperty(int[] rid, string property, Dictionary<string, object> result)
        {
            WithResolvedElement(rid, "getProperty", delegate(AutomationElement el)
            {
                object value;
                if (property == "name")
                {
                    string n = el.Current.Name;
                    value = n == null ? "" : n;
                }
                else if (property == "automationId")
                {
                    string a = el.Current.AutomationId;
                    value = a == null ? "" : a;
                }
                else if (property == "controlType")
                {
                    value = TypeNameById(el.Current.ControlType.Id);
                }
                else if (property == "enabled")
                {
                    value = el.Current.IsEnabled;
                }
                else if (property == "bounds")
                {
                    value = BoundsJson(el.Current.BoundingRectangle);
                }
                else
                {
                    value = ValueOfElement(el); // 'value': null when unsupported
                }
                result["property"] = property;
                result["value"] = value;
            });
        }

        private static void DoFocusElement(int[] rid, Dictionary<string, object> result)
        {
            WithResolvedElement(rid, "focus", delegate(AutomationElement el) { el.SetFocus(); });
            int[] nowRid = null;
            try
            {
                AutomationElement f = AutomationElement.FocusedElement;
                if (f != null)
                {
                    nowRid = f.GetRuntimeId();
                }
            }
            catch (Exception) { }
            result["runtimeId"] = nowRid == null || nowRid.Length == 0 ? rid : nowRid;
        }

        // runtimeId: number[] (the UIA runtime id of a uia.snapshot /
        // uia.focused element record). JavaScriptSerializer hands arrays back
        // as ArrayList, so enumerate any IEnumerable except strings.
        private static int[] RequireRuntimeId(Dictionary<string, object> p)
        {
            object v = Rpc.GetField(p, "runtimeId", null);
            if (v == null)
            {
                throw new SidecarException("INVALID_PARAMS", "missing required parameter \"runtimeId\"");
            }
            System.Collections.IEnumerable en = v as System.Collections.IEnumerable;
            if (en == null || v is string)
            {
                throw new SidecarException("INVALID_PARAMS", "\"runtimeId\" must be an array of numbers");
            }
            List<int> ids = new List<int>();
            foreach (object item in en)
            {
                if (item == null)
                {
                    throw new SidecarException("INVALID_PARAMS", "\"runtimeId\" entries must be numbers");
                }
                int id;
                try
                {
                    id = Convert.ToInt32(item, CultureInfo.InvariantCulture);
                }
                catch (Exception)
                {
                    throw new SidecarException("INVALID_PARAMS",
                        "\"runtimeId\" entries must be 32-bit integers, got " + item);
                }
                ids.Add(id);
            }
            if (ids.Count == 0)
            {
                throw new SidecarException("INVALID_PARAMS", "\"runtimeId\" must not be empty");
            }
            return ids.ToArray();
        }

        // One desktop-wide FindFirst by runtime id. Runtime ids stay valid
        // only while the element lives, so a miss is ELEMENT_NOT_FOUND.
        private static AutomationElement FindByRuntimeId(int[] rid)
        {
            Condition cond = new PropertyCondition(AutomationElement.RuntimeIdProperty, rid);
            AutomationElement el = AutomationElement.RootElement.FindFirst(TreeScope.Subtree, cond);
            if (el == null)
            {
                throw new SidecarException("ELEMENT_NOT_FOUND",
                    "no live element with runtime id " + RidKey(rid) + " (the window may have closed or rebuilt)");
            }
            return el;
        }

        // Runs act on the runtimeId-resolved element: the element cache
        // first, one desktop FindFirst on a miss. A stale cached element
        // (ElementNotAvailableException) is invalidated and re-resolved
        // exactly once before failing; every other failure invalidates the
        // entry and maps through MapActionError.
        private static void WithResolvedElement(int[] rid, string what, Action<AutomationElement> act)
        {
            AutomationElement el = TakeCached(rid);
            bool fromCache = el != null;
            try
            {
                if (!fromCache)
                {
                    el = FindByRuntimeId(rid);
                    PutCached(rid, el);
                }
                act(el);
                return;
            }
            catch (Exception first)
            {
                InvalidateCached(rid);
                if (!fromCache || !(first is ElementNotAvailableException))
                {
                    throw MapActionError(rid, what, first);
                }
                Rpc.Log("uia." + what + ": cached element stale (ElementNotAvailableException); "
                    + "re-resolving runtime id " + RidKey(rid));
            }

            // The cached element was stale: resolve once more and retry the act.
            AutomationElement fresh = FindByRuntimeId(rid);
            PutCached(rid, fresh);
            try
            {
                act(fresh);
            }
            catch (Exception second)
            {
                InvalidateCached(rid);
                throw MapActionError(rid, what, second);
            }
        }

        // Maps an act failure onto the protocol: UIPI_BLOCKED when the target
        // refused the cross-integrity call, ELEMENT_NOT_FOUND when the element
        // vanished, SidecarExceptions verbatim, everything else raw (RunOnMta
        // wraps it as UIA_ERROR with the exact CLR type and message).
        private static Exception MapActionError(int[] rid, string what, Exception ex)
        {
            if (ex is SidecarException)
            {
                return ex;
            }
            if (IsAccessDenied(ex))
            {
                return new SidecarException("UIPI_BLOCKED",
                    "the target process refused the UIA call (UIPI / elevated window): "
                    + ex.GetType().Name + ": " + ex.Message);
            }
            if (ex is ElementNotAvailableException)
            {
                return new SidecarException("ELEMENT_NOT_FOUND",
                    "runtime id " + RidKey(rid) + " disappeared during " + what);
            }
            return ex;
        }

        // E_ACCESSDENIED is the HRESULT UIPI surfaces when a normal-IL
        // process drives an elevated one through UIA.
        private static bool IsAccessDenied(Exception ex)
        {
            if (ex is UnauthorizedAccessException)
            {
                return true;
            }
            COMException com = ex as COMException;
            return com != null && com.ErrorCode == unchecked((int)0x80070005);
        }

        // The element's current pattern object, or PATTERN_UNAVAILABLE naming it.
        private static object CurrentPattern(AutomationElement el, AutomationPattern wanted, string patternName)
        {
            object obj;
            if (!el.TryGetCurrentPattern(wanted, out obj) || obj == null)
            {
                throw new SidecarException("PATTERN_UNAVAILABLE",
                    "the element does not support the " + patternName + " pattern");
            }
            return obj;
        }

        // The element's ValuePattern value, or null when it has no Value
        // support (reported as JSON null, never an error). Availability
        // failures bubble up so WithResolvedElement can re-resolve.
        private static object ValueOfElement(AutomationElement el)
        {
            object obj;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out obj) && obj != null)
            {
                ValuePattern vp = (ValuePattern)obj;
                string v = vp.Current.Value;
                if (v != null)
                {
                    return v;
                }
            }
            try
            {
                object raw = el.GetCurrentPropertyValue(ValuePattern.ValueProperty);
                return raw == null ? null : Convert.ToString(raw, CultureInfo.InvariantCulture);
            }
            catch (ElementNotAvailableException)
            {
                throw;
            }
            catch (Exception)
            {
                return null;
            }
        }

        private static Dictionary<string, object> BoundsJson(System.Windows.Rect rect)
        {
            if (rect.IsEmpty)
            {
                return null;
            }
            Dictionary<string, object> b = new Dictionary<string, object>();
            b["x"] = (int)Math.Round(rect.X);
            b["y"] = (int)Math.Round(rect.Y);
            b["width"] = (int)Math.Round(rect.Width);
            b["height"] = (int)Math.Round(rect.Height);
            return b;
        }

        // ---- element cache --------------------------------------------------------

        // Resolved elements are kept for ElementCacheTtlMs keyed by their
        // runtime id, so a snapshot -> act sequence does not pay a second
        // desktop-wide FindFirst per step; entries die with their element.
        private sealed class CacheEntry
        {
            public AutomationElement Element;
            public DateTime ExpiresAtUtc;
        }

        private static readonly object ElementCacheLock = new object();
        private static readonly Dictionary<string, CacheEntry> ElementCache = new Dictionary<string, CacheEntry>();

        private static string RidKey(int[] rid)
        {
            StringBuilder sb = new StringBuilder(rid.Length * 6);
            for (int i = 0; i < rid.Length; i++)
            {
                if (i > 0)
                {
                    sb.Append(',');
                }
                sb.Append(rid[i].ToString(CultureInfo.InvariantCulture));
            }
            return sb.ToString();
        }

        private static AutomationElement TakeCached(int[] rid)
        {
            string key = RidKey(rid);
            lock (ElementCacheLock)
            {
                CacheEntry e;
                if (ElementCache.TryGetValue(key, out e))
                {
                    if (e.ExpiresAtUtc > DateTime.UtcNow)
                    {
                        return e.Element;
                    }
                    ElementCache.Remove(key);
                }
                return null;
            }
        }

        private static void PutCached(int[] rid, AutomationElement el)
        {
            if (el == null)
            {
                return;
            }
            lock (ElementCacheLock)
            {
                if (ElementCache.Count >= MaxCachedElements)
                {
                    ElementCache.Clear(); // crude bound; entries live for seconds anyway
                }
                CacheEntry e = new CacheEntry();
                e.Element = el;
                e.ExpiresAtUtc = DateTime.UtcNow.AddMilliseconds(ElementCacheTtlMs);
                ElementCache[RidKey(rid)] = e;
            }
        }

        private static void InvalidateCached(int[] rid)
        {
            lock (ElementCacheLock)
            {
                ElementCache.Remove(RidKey(rid));
            }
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
                // No explicit hwnd: follow the foreground window on every poll so a
                // dialog/popup/new app that takes focus mid-wait is searched too.
                if (!hwndParam.HasValue)
                {
                    root = WaitForRoot(null);
                }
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
                    // No explicit hwnd: a window that just opened may not have taken
                    // focus (launched from a background process, focus-stealing
                    // prevention). Check the desktop's TOP-LEVEL windows too — one
                    // cheap level, not a whole-desktop subtree walk.
                    if (!hwndParam.HasValue && TopLevelMatch(q, cond, scan, result))
                    {
                        return;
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

        // One-level search of the desktop's top-level windows (see DoWaitFor).
        private static bool TopLevelMatch(QuerySpec q, Condition cond, bool scan, Dictionary<string, object> result)
        {
            AutomationElement desktop = AutomationElement.RootElement;
            if (!scan)
            {
                AutomationElement hit = desktop.FindFirst(TreeScope.Children, cond);
                if (hit == null)
                {
                    return false;
                }
                Found(result, hit.Current.Name, hit.Current.NativeWindowHandle);
                return true;
            }
            AutomationElementCollection wins = desktop.FindAll(TreeScope.Children, Condition.TrueCondition);
            foreach (AutomationElement w in wins)
            {
                string n;
                int h;
                try
                {
                    n = w.Current.Name;
                    h = w.Current.NativeWindowHandle;
                }
                catch (Exception)
                {
                    continue; // window closed between enumeration and read
                }
                if (n != null && n.IndexOf(q.NameContains, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    Found(result, n, h);
                    return true;
                }
            }
            return false;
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
            // No hwnd: scope to the foreground window like uia.snapshot does.
            // A desktop-wide FindAll(TrueCondition) walks every window of
            // every app and blows any realistic deadline; the desktop root is
            // only the last resort when there is no usable foreground window.
            IntPtr fg = GetForegroundWindow();
            AutomationElement fgEl = null;
            if (fg != IntPtr.Zero)
            {
                try { fgEl = AutomationElement.FromHandle(fg); }
                catch (Exception) { }
            }
            return fgEl != null ? fgEl : AutomationElement.RootElement;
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
            // Some UIA proxies (e.g. the Win32 title bar of Notepad) throw
            // InvalidOperationException from BoundingRectangle; that must cost
            // one element its bounds, not the whole snapshot.
            System.Windows.Rect rect = System.Windows.Rect.Empty;
            try { rect = info.BoundingRectangle; }
            catch (Exception) { }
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
                catch (Exception ex) { captured[0] = ex; Rpc.Log(what + ": worker failed: " + ex); }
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
