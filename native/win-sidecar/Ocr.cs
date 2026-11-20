// OCR via Windows.Media.Ocr (M5a): base64 PNG -> InMemoryRandomAccessStream/
// DataWriter -> BitmapDecoder -> SoftwareBitmap -> OcrEngine.RecognizeAsync.
// Engines are cached per language tag. WinRT async is blocked on through the
// Completed event: System.Runtime.WindowsRuntime's AsTask extensions do not
// bind against per-namespace winmd references (they unify with the aggregate
// "Windows" contract), so this uses only Windows.Foundation types. Every
// request runs on a one-shot MTA worker joined with a timeout so a broken
// image or a stuck decode can never wedge the stdin loop.

using System;
using System.Collections.Generic;
using System.Threading;
using Windows.Foundation;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

namespace WinSidecar
{
    internal static class Ocr
    {
        private const int DefaultTimeoutMs = 30000;

        private static readonly object EngineLock = new object();
        private static readonly Dictionary<string, OcrEngine> Engines = new Dictionary<string, OcrEngine>();

        // recognize {pngBase64, language?, timeoutMs?}
        public static Dictionary<string, object> Recognize(Dictionary<string, object> p)
        {
            string pngBase64 = Rpc.RequireString(p, "pngBase64");
            string language = Rpc.GetString(p, "language", null);
            if (language != null && language.Trim().Length == 0)
            {
                language = null; // "" behaves like "not given"
            }
            int timeoutMs = ClampTimeout(Rpc.GetInt(p, "timeoutMs", DefaultTimeoutMs), 1000, 120000);

            Dictionary<string, object> result = new Dictionary<string, object>();
            RunOnMta("ocr.recognize", "OCR_TIMEOUT", "OCR_ERROR", timeoutMs,
                delegate { DoRecognize(pngBase64, language, timeoutMs, result); });
            return result;
        }

        private static void DoRecognize(string pngBase64, string language, int timeoutMs,
            Dictionary<string, object> result)
        {
            byte[] bytes = DecodeBase64(pngBase64);
            OcrEngine engine = ResolveEngine(language);
            string tagUsed = engine.RecognizerLanguage.LanguageTag;

            SoftwareBitmap bmp = null;
            try
            {
                using (InMemoryRandomAccessStream stream = new InMemoryRandomAccessStream())
                {
                    using (DataWriter writer = new DataWriter(stream.GetOutputStreamAt(0)))
                    {
                        writer.WriteBytes(bytes);
                        BlockOn<uint>((IAsyncOperation<uint>)writer.StoreAsync(), timeoutMs, "OCR_DECODE_FAILED");
                        BlockOn<bool>(writer.FlushAsync(), timeoutMs, "OCR_DECODE_FAILED");
                    }
                    stream.Seek(0);
                    BitmapDecoder decoder = BlockOn<BitmapDecoder>(
                        BitmapDecoder.CreateAsync(stream), timeoutMs, "OCR_DECODE_FAILED");
                    bmp = BlockOn<SoftwareBitmap>(
                        decoder.GetSoftwareBitmapAsync(), timeoutMs, "OCR_DECODE_FAILED");
                }
                // OcrEngine only accepts Gray8 and Bgra8 software bitmaps.
                if (bmp.BitmapPixelFormat != BitmapPixelFormat.Gray8
                    && bmp.BitmapPixelFormat != BitmapPixelFormat.Bgra8)
                {
                    bmp = SoftwareBitmap.Convert(bmp, BitmapPixelFormat.Bgra8);
                }
                OcrResult ocr = BlockOn<OcrResult>(
                    engine.RecognizeAsync(bmp), timeoutMs, "OCR_RECOGNIZE_FAILED");
                FillResult(result, ocr, tagUsed);
            }
            finally
            {
                if (bmp != null)
                {
                    try { bmp.Dispose(); }
                    catch (Exception) { }
                }
            }
        }

        // {text, language_used, available_languages, lines:[{text,x,y,width,height,words}]}
        // A line has no own rect in the WinRT contract, so its box is the union
        // of its word boxes (null when the line has no words).
        private static void FillResult(Dictionary<string, object> result, OcrResult ocr, string tagUsed)
        {
            result["text"] = ocr.Text == null ? "" : ocr.Text;
            result["language_used"] = tagUsed;
            result["available_languages"] = AvailableTags();
            List<Dictionary<string, object>> lines = new List<Dictionary<string, object>>(ocr.Lines.Count);
            foreach (OcrLine line in ocr.Lines)
            {
                Dictionary<string, object> ld = new Dictionary<string, object>();
                ld["text"] = line.Text == null ? "" : line.Text;
                List<Dictionary<string, object>> words = new List<Dictionary<string, object>>(line.Words.Count);
                bool any = false;
                double x = 0, y = 0, w = 0, h = 0;
                foreach (OcrWord word in line.Words)
                {
                    var r = word.BoundingRect;
                    words.Add(BoxJson(word.Text, r.X, r.Y, r.Width, r.Height));
                    if (!any)
                    {
                        x = r.X; y = r.Y; w = r.Width; h = r.Height;
                        any = true;
                    }
                    else
                    {
                        double left = Math.Min(x, r.X);
                        double top = Math.Min(y, r.Y);
                        double right = Math.Max(x + w, r.X + r.Width);
                        double bottom = Math.Max(y + h, r.Y + r.Height);
                        x = left; y = top; w = right - left; h = bottom - top;
                    }
                }
                if (any)
                {
                    ld["x"] = (int)Math.Round(x);
                    ld["y"] = (int)Math.Round(y);
                    ld["width"] = (int)Math.Round(w);
                    ld["height"] = (int)Math.Round(h);
                }
                else
                {
                    ld["x"] = null;
                    ld["y"] = null;
                    ld["width"] = null;
                    ld["height"] = null;
                }
                ld["words"] = words;
                lines.Add(ld);
            }
            result["lines"] = lines;
        }

        private static Dictionary<string, object> BoxJson(string text, double x, double y,
            double width, double height)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["text"] = text == null ? "" : text;
            d["x"] = (int)Math.Round(x);
            d["y"] = (int)Math.Round(y);
            d["width"] = (int)Math.Round(width);
            d["height"] = (int)Math.Round(height);
            return d;
        }

        // ---- language / engine resolution ------------------------------------

        // language == null: first user-profile language with an installed
        // engine. Otherwise the tag must be well-formed BCP-47 and installed.
        private static OcrEngine ResolveEngine(string language)
        {
            if (language == null)
            {
                lock (EngineLock)
                {
                    OcrEngine cached;
                    if (Engines.TryGetValue("user", out cached))
                    {
                        return cached;
                    }
                }
                OcrEngine engine = OcrEngine.TryCreateFromUserProfileLanguages();
                if (engine == null)
                {
                    throw new SidecarException("OCR_ENGINE_UNAVAILABLE",
                        "no OCR engine for the user profile languages (available: " + TagsJoined() + ")");
                }
                lock (EngineLock)
                {
                    Engines["user"] = engine;
                }
                return engine;
            }
            string tag = language.Trim();
            if (!Language.IsWellFormed(tag))
            {
                throw new SidecarException("OCR_INVALID_LANGUAGE",
                    "\"" + language + "\" is not a well-formed BCP-47 language tag");
            }
            Language lang = new Language(tag);
            string key = lang.LanguageTag; // canonical form
            lock (EngineLock)
            {
                OcrEngine cached;
                if (Engines.TryGetValue("lang:" + key, out cached))
                {
                    return cached;
                }
            }
            OcrEngine fresh = OcrEngine.TryCreateFromLanguage(lang);
            if (fresh == null)
            {
                throw new SidecarException("OCR_LANGUAGE_UNAVAILABLE",
                    "no OCR engine installed for language \"" + key + "\" (available: " + TagsJoined() + ")");
            }
            lock (EngineLock)
            {
                Engines["lang:" + key] = fresh;
            }
            return fresh;
        }

        private static List<string> AvailableTags()
        {
            List<string> tags = new List<string>();
            foreach (Language l in OcrEngine.AvailableRecognizerLanguages)
            {
                tags.Add(l.LanguageTag);
            }
            return tags;
        }

        private static string TagsJoined()
        {
            List<string> tags = AvailableTags();
            return tags.Count == 0 ? "<none>" : string.Join(", ", tags.ToArray());
        }

        // ---- helpers --------------------------------------------------------------

        // Raw base64, or a data: URL whose payload is stripped.
        private static byte[] DecodeBase64(string pngBase64)
        {
            string b64 = pngBase64.Trim();
            if (b64.StartsWith("data:", StringComparison.Ordinal))
            {
                int cut = b64.IndexOf(";base64,", StringComparison.Ordinal);
                if (cut >= 0)
                {
                    b64 = b64.Substring(cut + ";base64,".Length).Trim();
                }
            }
            try
            {
                return Convert.FromBase64String(b64);
            }
            catch (Exception ex)
            {
                throw new SidecarException("INVALID_PARAMS",
                    "\"pngBase64\" is not valid base64: " + ex.Message);
            }
        }

        // Blocks on a WinRT async operation using only Windows.Foundation.winmd
        // types. GetResults rethrows the underlying WinRT error on failure.
        private static T BlockOn<T>(IAsyncOperation<T> op, int timeoutMs, string errorCode)
        {
            ManualResetEvent done = new ManualResetEvent(false);
            op.Completed += new AsyncOperationCompletedHandler<T>(
                delegate(IAsyncOperation<T> sender, AsyncStatus status) { done.Set(); });
            if (!done.WaitOne(timeoutMs))
            {
                throw new SidecarException("OCR_TIMEOUT",
                    "a WinRT async operation did not complete within " + timeoutMs + " ms");
            }
            if (((IAsyncInfo)op).Status == AsyncStatus.Canceled)
            {
                throw new SidecarException(errorCode, "the WinRT operation was canceled");
            }
            try
            {
                return op.GetResults();
            }
            catch (Exception ex)
            {
                throw new SidecarException(errorCode, ex.GetType().Name + ": " + ex.Message);
            }
        }

        // Same contract as Uia.RunOnMta (kept per-module so each file stands
        // alone, mirroring the P/Invoke style of Windows.cs/Capture.cs).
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
