using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Diagnostics;
using System.Threading;

internal static class Locator
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct Bounds { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    internal struct GuiThreadInfo
    {
        internal int size, flags;
        internal IntPtr active, focus, capture, menuOwner, moveSize, caret;
        internal Bounds caretRect;

        internal bool Moving(IntPtr hwnd)
        {
            const int GuiInMoveSize = 2;
            return (flags & GuiInMoveSize) != 0 && active == hwnd && moveSize == hwnd;
        }
    }
    [DllImport("user32")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr dpi);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr proc);
    [DllImport("kernel32", CharSet=CharSet.Unicode, ExactSpelling=true)]
    static extern int GetPackageFamilyName(IntPtr proc, ref int size, StringBuilder name);
    [DllImport("kernel32", CharSet=CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(IntPtr proc, uint flags, StringBuilder name, ref int size);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int key, out Bounds value, int size);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int key, out int value, int size);

    internal static bool IsCodex(string family, string image, string windowClass)
    {
        return family == "OpenAI.Codex_2p2nqsd0c76g0" && windowClass == "Chrome_WidgetWin_1" &&
            (String.Equals(image, "ChatGPT.exe", StringComparison.OrdinalIgnoreCase) ||
             String.Equals(image, "Codex.exe", StringComparison.OrdinalIgnoreCase));
    }

    static bool Target(IntPtr hwnd, uint pid)
    {
        var cls = new StringBuilder(128);
        if (GetClassName(hwnd, cls, cls.Capacity) == 0 || cls.ToString() != "Chrome_WidgetWin_1") return false;
        IntPtr proc = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (proc == IntPtr.Zero) return false;
        try {
            var family = new StringBuilder(128);
            var path = new StringBuilder(1024);
            int n = family.Capacity, m = path.Capacity;
            return GetPackageFamilyName(proc, ref n, family) == 0 &&
                QueryFullProcessImageName(proc, 0, path, ref m) &&
                IsCodex(family.ToString(), Path.GetFileName(path.ToString()), cls.ToString());
        } finally { CloseHandle(proc); }
    }

    internal static bool Valid(Bounds rect, uint dpi)
    {
        long w = (long)rect.right - rect.left, h = (long)rect.bottom - rect.top;
        return w >= 300 && h >= 240 && w <= 32768 && h <= 32768 && dpi >= 48 && dpi <= 960;
    }

    internal sealed class Frame
    {
        internal IntPtr hwnd;
        internal uint pid, dpi;
        internal Bounds bounds;
        internal volatile bool background;
        internal bool moved, translated;

        internal bool Same(Frame other)
        {
            return other != null && hwnd == other.hwnd && pid == other.pid && dpi == other.dpi &&
                bounds.Equals(other.bounds);
        }
    }

    static Frame Foreground()
    {
        IntPtr hwnd = GetForegroundWindow();
        var frame = Inspect(hwnd);
        return hwnd == GetForegroundWindow() ? frame : null;
    }

    internal static Frame Inspect(IntPtr hwnd)
    {
        uint pid;
        int cloaked;
        Bounds b;
        if (hwnd == IntPtr.Zero || !IsWindowVisible(hwnd) || IsIconic(hwnd) ||
            GetWindowThreadProcessId(hwnd, out pid) == 0 || !Target(hwnd, pid) ||
            DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) != 0 || cloaked != 0 ||
            DwmGetWindowAttribute(hwnd, 9, out b, 16) != 0) return null;
        uint dpi = GetDpiForWindow(hwnd);
        if (!Valid(b, dpi)) return null;
        return new Frame { hwnd = hwnd, pid = pid, dpi = dpi, bounds = b };
    }

    // Only the foreground polling thread can nominate a window. A minimized
    // window may return, but never adopt an arbitrary background process.
    internal sealed class Follower
    {
        Frame last;

        internal Frame Select(Frame front, Func<IntPtr, Frame> inspect)
        {
            if (front != null) { last = front; return front; }
            if (last == null) return null;
            var next = inspect(last.hwnd);
            if (next == null) return null;
            if (next.hwnd != last.hwnd || next.pid != last.pid) { last = null; return null; }
            next.background = true;
            return next;
        }

        internal Frame Poll()
        {
            var front = Foreground();
            uint pid;
            if (front == null && last != null &&
                (GetWindowThreadProcessId(last.hwnd, out pid) == 0 || pid != last.pid)) last = null;
            return Select(front, Inspect);
        }
    }

    static object Rect(Bounds b)
    {
        return new { x = b.left, y = b.top, width = b.right - b.left, height = b.bottom - b.top };
    }

    const string Hidden = "{\"visible\":false}";
    static readonly JavaScriptSerializer json = new JavaScriptSerializer();
    internal static string Encode(Frame frame, UiProbe.Result result)
    {
        if (frame == null) return Hidden;
        return json.Serialize(new {
            visible = true, windowId = frame.pid + ":" + frame.hwnd.ToInt64(), background = frame.background,
            dpi = frame.dpi, rect = Rect(frame.bounds),
            anchor = result != null && result.anchor.HasValue ? Rect(result.anchor.Value) : null,
            binding = result == null ? null : result.binding
        });
    }

    static readonly Stopwatch clock = Stopwatch.StartNew();
    static readonly ManualResetEvent stop = new ManualResetEvent(false);
    static readonly AutoResetEvent ready = new AutoResetEvent(false);
    static readonly AutoResetEvent changed = new AutoResetEvent(false);
    static volatile Frame active;
    static volatile Sample latest;

    sealed class Sample
    {
        internal Frame frame;
        internal long started;
        internal UiProbe.Result result;
    }

    internal static bool StillActive(Frame frame, Func<Frame> foreground)
    {
        // A worker can run between polls. Check both the live window and
        // the activation token, including after the Win32 calls.
        return frame != null && active == frame && frame.Same(foreground()) && active == frame;
    }

    internal static Frame Track(Frame frame)
    {
        var previous = active;
        if (frame == null && previous == null) return null;
        if (frame == null || !frame.Same(previous) || (previous.background && !frame.background)) {
            if (frame != null) {
                frame.moved = previous != null && previous.hwnd == frame.hwnd &&
                    previous.pid == frame.pid && !frame.Same(previous);
                frame.translated = frame.moved && !previous.background && !frame.background &&
                    previous.dpi == frame.dpi &&
                    previous.bounds.right - previous.bounds.left == frame.bounds.right - frame.bounds.left &&
                    previous.bounds.bottom - previous.bounds.top == frame.bounds.bottom - frame.bounds.top;
            }
            active = frame;
            changed.Set();
        } else previous.background = frame.background;
        return active;
    }

    static bool Dragging(IntPtr hwnd)
    {
        var info = new GuiThreadInfo { size = Marshal.SizeOf(typeof(GuiThreadInfo)) };
        return GetGUIThreadInfo(0, ref info) && info.Moving(hwnd);
    }

    internal static bool WaitForProbe(Frame frame, bool follow, Func<IntPtr, bool> dragging, Func<int, bool> interrupted)
    {
        if (interrupted(40)) return false;
        if (!follow || !frame.translated) return true;
        // Direction changes can be quiet for longer than the normal debounce.
        // A new frame or shutdown wakes us immediately. Bound a stationary
        // hold well inside the 1300 ms selection lease, even if no end arrives.
        for (int i = 0; i < 20 && !frame.background && dragging(frame.hwnd); i++) {
            if (interrupted(12)) return false;
        }
        return true;
    }

    internal static int NextProbeDelay(Frame frame, bool follow, bool first, UiProbe.Result result)
    {
        if (frame.background) return 1000;
        // Publish a missing gap immediately. A footer can be between layouts
        // just after a translation. Recheck it once, without caching a gap.
        if (follow && first && frame.translated && (result == null || !result.anchor.HasValue)) return 25;
        return 600;
    }

    // The UIA provider may stall. Keep it off the foreground loop and allow at
    // most one outstanding call. A new activation always gets a new frame token.
    static void Observe(bool follow)
    {
        UIA.IUIAutomation ui = null;
        var wake = new WaitHandle[] { stop, changed };
        while (!stop.WaitOne(0)) {
            // Consume notifications before taking the token. Changes during
            // the probe wake the next iteration without queuing extra scans.
            changed.Reset();
            var frame = active;
            if (frame == null) { WaitHandle.WaitAny(wake); continue; }
            bool first = latest == null || latest.frame != frame;
            if (frame.moved && first &&
                !WaitForProbe(frame, follow, Dragging, ms => WaitHandle.WaitAny(wake, ms) != WaitHandle.WaitTimeout)) continue;
            var sample = new Sample { frame = frame, started = clock.ElapsedMilliseconds };
            try {
                if (ui == null) ui = new UIA.CUIAutomation();
                Func<bool> current = () => StillActive(frame, () => frame.background ? Inspect(frame.hwnd) : Foreground()) &&
                    Fresh(active, frame, clock.ElapsedMilliseconds - sample.started);
                if (current()) sample.result = UiProbe.Read(ui, frame, current);
                // Chromium may initially expose a document with no children.
                if (latest == null && active == frame &&
                    (sample.result == null || (sample.result.binding == null && sample.result.anchor == null))) {
                    if (stop.WaitOne(180)) return;
                    if (current()) sample.result = UiProbe.Read(ui, frame, current);
                }
            } catch (Exception) { sample.result = null; ui = null; }
            if (active == frame) { latest = sample; ready.Set(); }
            WaitHandle.WaitAny(wake, NextProbeDelay(frame, follow, first, sample.result));
        }
    }

    static void WatchParent()
    {
        try {
            var input = Console.OpenStandardInput();
            while (input.ReadByte() != -1) {}
        } catch (IOException) {}
        finally { stop.Set(); }
    }

    internal static bool Fresh(Frame current, Frame sampled, long age)
    {
        return current != null && current == sampled && age >= 0 && age < 1300;
    }

    internal static void WaitForSample(Func<Frame> foreground, Func<int, bool> wait)
    {
        long deadline = clock.ElapsedMilliseconds + 1300;
        while (active != null) {
            int remaining = (int)(deadline - clock.ElapsedMilliseconds);
            if (remaining <= 0) break;
            bool done = wait(Math.Min(remaining, 100));
            Track(foreground());
            if (done) break;
        }
    }

    internal static void Run(bool once, Func<Frame> foreground, bool follow = false)
    {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) { Console.WriteLine(Hidden); return; }
        active = foreground();
        if (!once) new Thread(WatchParent) { IsBackground = true }.Start();
        if (!once || active != null) new Thread(() => Observe(follow)) { IsBackground = true }.Start();
        if (once) WaitForSample(foreground, ready.WaitOne);

        string previous = null;
        long sent = 0;
        var events = new WaitHandle[] { stop, ready };
        long movingUntil = 0;
        do {
            var before = active;
            Track(foreground());
            var sample = latest;
            long now = clock.ElapsedMilliseconds;
            // While dragging, track only the inexpensive window bounds more
            // frequently. Flush a verified UIA result as soon as it arrives.
            if (before != active && active != null && active.moved) movingUntil = now + 200;
            string line = Encode(active, sample != null && Fresh(active, sample.frame, now - sample.started)
                ? sample.result : null);
            if (line != previous || now - sent >= 1000) {
                Console.WriteLine(line);
                previous = line;
                sent = now;
            }
        } while (!once && WaitHandle.WaitAny(events, clock.ElapsedMilliseconds < movingUntil ? 25 : 100) != 0);
    }

    static int Main(string[] args)
    {
        bool once = args.Length == 1 && args[0] == "--once";
        bool follow = args.Length == 1 && args[0] == "--follow-window";
        if (args.Length > 0 && !once && !follow && !(args.Length == 1 && args[0] == "--watch")) return 2;
        try {
            if (follow) Run(false, new Follower().Poll, true);
            else Run(once, Foreground);
        }
        catch (IOException) { return 0; }
        catch (Exception) { Console.WriteLine(Hidden); return 1; }
        finally { stop.Set(); }
        return 0;
    }
}
