using System;
using System.Configuration;
using System.Data;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;

namespace HaYTooLPlayer;

/// <summary>
/// Interaction logic for App.xaml
/// </summary>
public partial class App : System.Windows.Application
{
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, ref COPYDATASTRUCT lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    private const uint SMTO_ABORTIFHUNG = 0x0002;
    private const uint ACTIVATION_MESSAGE_TIMEOUT_MS = 3000;
    private const int WM_COPYDATA = 0x004A;

    [StructLayout(LayoutKind.Sequential)]
    public struct COPYDATASTRUCT
    {
        public IntPtr dwData;
        public int cbData;
        [MarshalAs(UnmanagedType.LPWStr)]
        public string lpData;
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AttachConsole(int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FreeConsole();

    private const int ATTACH_PARENT_PROCESS = -1;
    private const uint ASFW_ANY = unchecked((uint)-1);

    private static void WriteCliConsoleOutput(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        try
        {
            if (AttachConsole(ATTACH_PARENT_PROCESS))
            {
                Console.OutputEncoding = Encoding.UTF8;
                Console.WriteLine();
                Console.WriteLine(text);
                Console.Out.Flush();
                FreeConsole();
            }
        }
        catch {}
    }

    private static Task HandleExtensionProtocolAsync(string rawArgs, bool waitForBackend)
    {
        return Task.Run(async () =>
        {
            try
            {
                string trimmed = rawArgs.Trim().Trim('"');
                if (!Uri.TryCreate(trimmed, UriKind.Absolute, out Uri? uri)) return;
                string action = uri.Host.ToLowerInvariant();
                if (action != "open-stream" && action != "download") return;

                var query = new System.Collections.Generic.Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                string qStr = uri.Query.TrimStart('?');
                foreach (string part in qStr.Split('&', StringSplitOptions.RemoveEmptyEntries))
                {
                    int eq = part.IndexOf('=');
                    if (eq <= 0) continue;
                    string k = Uri.UnescapeDataString(part.Substring(0, eq).Replace('+', ' '));
                    string v = Uri.UnescapeDataString(part.Substring(eq + 1).Replace('+', ' '));
                    query[k] = v;
                }

                string portStr = query.TryGetValue("port", out var pVal) && int.TryParse(pVal, out int pn) && pn > 0 ? pn.ToString() : "4141";
                string baseUrl = $"http://127.0.0.1:{portStr}";
                using var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(5) };

                if (waitForBackend)
                {
                    bool ready = false;
                    for (int i = 0; i < 40; i++)
                    {
                        try
                        {
                            var health = await http.GetAsync($"{baseUrl}/api/version");
                            if (health.IsSuccessStatusCode)
                            {
                                ready = true;
                                break;
                            }
                        }
                        catch {}
                        await Task.Delay(500);
                    }
                    if (!ready) return;
                    if (action == "open-stream")
                    {
                        // WebView2, app.js ve SSE bağlantısının soğuk açılışta tam hazır olması için bekle
                        await Task.Delay(3500);
                    }
                }

                string pageUrl = query.TryGetValue("url", out var uVal) ? uVal : "";
                string streamUrl = query.TryGetValue("stream", out var sVal) ? sVal : "";
                string title = query.TryGetValue("title", out var tVal) ? tVal : "";
                string referer = query.TryGetValue("referer", out var rVal) ? rVal : pageUrl;

                string endpoint;
                string jsonBody;
                if (action == "download")
                {
                    endpoint = $"{baseUrl}/api/downloader/download";
                    bool hasDirect = !string.IsNullOrEmpty(streamUrl);
                    var payload = new System.Collections.Generic.Dictionary<string, object?>
                    {
                        ["url"] = hasDirect ? streamUrl : pageUrl,
                        ["webUrl"] = pageUrl,
                        ["referer"] = referer,
                        ["title"] = string.IsNullOrEmpty(title) ? null : title,
                        ["platform"] = hasDirect ? "webstream" : null,
                        ["format"] = "video-best"
                    };
                    jsonBody = System.Text.Json.JsonSerializer.Serialize(payload);
                }
                else
                {
                    endpoint = $"{baseUrl}/api/tools/open-web-stream";
                    var payload = new System.Collections.Generic.Dictionary<string, object?>
                    {
                        ["url"] = pageUrl,
                        ["directMediaUrl"] = string.IsNullOrEmpty(streamUrl) ? null : streamUrl,
                        ["title"] = string.IsNullOrEmpty(title) ? null : title,
                        ["referer"] = referer
                    };
                    jsonBody = System.Text.Json.JsonSerializer.Serialize(payload);
                }

                using var content = new System.Net.Http.StringContent(jsonBody, System.Text.Encoding.UTF8, "application/json");
                await http.PostAsync(endpoint, content);
            }
            catch {}
        });
    }

    private static string? ResolveEffectiveCliCommand(string rawArgs)
    {
        if (!TrayManager.IsHeadlessCliCommand(rawArgs)) return null;
        string trimmed = rawArgs.Trim();
        string first = trimmed.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries)[0].ToLowerInvariant().TrimStart('-', '/');
        if (first == "paste" || first == "pano" || first == "clipboard")
        {
            try
            {
                if (System.Windows.Clipboard.ContainsText())
                {
                    string clip = System.Windows.Clipboard.GetText().Trim();
                    if (clip.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || clip.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                    {
                        return "pd " + clip;
                    }
                    WriteCliConsoleOutput("[Console] Panodaki metin geçerli bir bağlantı (http/https) değil.");
                    return "";
                }
                WriteCliConsoleOutput("[Console] Pano boş veya metin içermiyor.");
                return "";
            }
            catch
            {
                return null;
            }
        }
        return trimmed;
    }

    private static IntPtr FindMainWindowForProcess(Process proc)
    {
        if (proc.MainWindowHandle != IntPtr.Zero)
        {
            return proc.MainWindowHandle;
        }

        IntPtr found = IntPtr.Zero;
        try
        {
            EnumWindows((hWnd, lParam) =>
            {
                GetWindowThreadProcessId(hWnd, out uint pid);
                if (pid == proc.Id)
                {
                    int titleLength = GetWindowTextLength(hWnd);
                    if (titleLength > 0)
                    {
                        var title = new StringBuilder(titleLength + 1);
                        GetWindowText(hWnd, title, title.Capacity);
                        string t = title.ToString();
                        if (t.Equals("Multimedia HaYTooL - Player", StringComparison.Ordinal) || t.Contains("Multimedia HaYTooL"))
                        {
                            found = hWnd;
                            return false;
                        }
                    }
                }
                return true;
            }, IntPtr.Zero);
        }
        catch {}
        return found;
    }

    private static Mutex? _instanceMutex;
    public static MainWindow? RootWindow;

    protected override void OnStartup(StartupEventArgs e)
    {
        string dbgPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
        try { File.AppendAllText(dbgPath, $"[{DateTime.Now}] >>> OnStartup ENTER: Args='{(e.Args != null ? string.Join(" ", e.Args) : "")}'\n"); } catch {}

        string rawArgs = (e.Args != null && e.Args.Length > 0) ? string.Join(" ", e.Args).Trim() : "/downlist";
        string checkLower = rawArgs.ToLowerInvariant();
        bool isExitReq = checkLower == "exit" || checkLower == "stop" || checkLower == "quit" || checkLower == "kill" || checkLower == "close" || checkLower == "--exit" || checkLower == "--stop" || checkLower == "/exit" || checkLower == "/stop";

        // 1. Single Instance Denetimi: Zaten açık bir oynatıcı varsa ikinci kopya başlatılmaz
        bool createdNew;
        _instanceMutex = new Mutex(true, "HaYTooLPlayer_SingleInstance_Mutex", out createdNew);
        try { File.AppendAllText(dbgPath, $"[{DateTime.Now}] >>> Mutex createdNew={createdNew}, isExitReq={isExitReq}\n"); } catch {}

        // Eğer uygulama zaten çalışmıyorken kapatma komutu çağrıldıysa hiçbir şey başlatmadan çık
        if (createdNew && isExitReq)
        {
            try { _instanceMutex.ReleaseMutex(); } catch {}
            Environment.Exit(0);
            return;
        }

        if (!createdNew)
        {
            try
            {
                try { File.AppendAllText(dbgPath, $"[{DateTime.Now}] Second instance started with args: '{rawArgs}'\n"); } catch {}

                if (rawArgs.StartsWith("haytool://open-stream", StringComparison.OrdinalIgnoreCase) ||
                    rawArgs.StartsWith("haytool://download", StringComparison.OrdinalIgnoreCase))
                {
                    _ = HandleExtensionProtocolAsync(rawArgs, waitForBackend: false);
                }

                // haytool://play/{videoId} veya /play/{videoId} çağrısını backend'e de HTTP ile ilet
                if (rawArgs.StartsWith("haytool://play/", StringComparison.OrdinalIgnoreCase) ||
                    rawArgs.StartsWith("haytool:play/", StringComparison.OrdinalIgnoreCase) ||
                    rawArgs.StartsWith("/play/", StringComparison.OrdinalIgnoreCase))
                {
                    string pVid = rawArgs.Replace("haytool://play/", "", StringComparison.OrdinalIgnoreCase)
                                         .Replace("haytool:play/", "", StringComparison.OrdinalIgnoreCase)
                                         .Replace("/play/", "", StringComparison.OrdinalIgnoreCase)
                                         .Trim().TrimEnd('/');
                    pVid = System.Text.RegularExpressions.Regex.Replace(pVid, @"[^a-zA-Z0-9_\-]", "");
                    if (!string.IsNullOrEmpty(pVid))
                    {
                        ThreadPool.QueueUserWorkItem(_ =>
                        {
                            try { TrayManager.TrySendHttpCliCommandStatic("play " + pVid, out string dummy); } catch {}
                        });
                    }
                }

                // Arka plan CLI komutuysa doğrudan yerel HTTP API üzerinden çalıştır ve çıktıyı terminale bas
                string? resolvedCli = ResolveEffectiveCliCommand(rawArgs);
                if (resolvedCli != null)
                {
                    if (resolvedCli.Length == 0)
                    {
                        Environment.Exit(1);
                        return;
                    }
                    if (TrayManager.TrySendHttpCliCommandStatic(resolvedCli, out string cliReply, out bool cliOk))
                    {
                        WriteCliConsoleOutput(cliReply);
                        Environment.Exit(cliOk ? 0 : 1);
                        return;
                    }
                }

                // UI rota/protokol/pencere argümanı değilse (hatalı yazım veya bilinmeyen komut),
                // arayüzü açıp WebView2'yi geçersiz yola yönlendirmek yerine doğrudan hata + öneri bas
                if (e.Args != null && e.Args.Length > 0 && !TrayManager.IsKnownUiOrLaunchArg(rawArgs))
                {
                    if (TrayManager.TrySendHttpCliCommandStatic(rawArgs.Trim(), out string errReply, out bool cliOk))
                    {
                        WriteCliConsoleOutput(errReply);
                        Environment.Exit(cliOk ? 0 : 1);
                        return;
                    }
                    WriteCliConsoleOutput(TrayManager.BuildUnknownCliCommandMessage(rawArgs));
                    Environment.Exit(1);
                    return;
                }

                Process current = Process.GetCurrentProcess();
                Process[] processes = Process.GetProcessesByName(current.ProcessName);
                Process? existing = processes.FirstOrDefault(p => p.Id != current.Id);

                if (existing != null)
                {
                    IntPtr hWnd = IntPtr.Zero;

                    // 1. Önce kaydedilmiş HWND dosyasını dene (.player_hwnd)
                    try
                    {
                        string hwndFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".player_hwnd");
                        if (File.Exists(hwndFile))
                        {
                            string content = File.ReadAllText(hwndFile).Trim();
                            if (long.TryParse(content, out long parsedHwnd) && parsedHwnd != 0)
                            {
                                IntPtr cand = new IntPtr(parsedHwnd);
                                GetWindowThreadProcessId(cand, out uint wPid);
                                if (wPid == existing.Id)
                                {
                                    hWnd = cand;
                                }
                            }
                        }
                    }
                    catch {}

                    // 2. HWND henüz bulunamadıysa EnumWindows ile tara
                    for (int attempt = 0; attempt < 15 && hWnd == IntPtr.Zero; attempt++)
                    {
                        hWnd = FindMainWindowForProcess(existing);
                        if (hWnd == IntPtr.Zero) Thread.Sleep(100);
                    }
                    try { File.AppendAllText(dbgPath, $"[{DateTime.Now}] Target PID: {existing.Id}, Target HWND: {hWnd}\n"); } catch {}

                    string fullArgs = rawArgs;

                    try
                    {
                        AllowSetForegroundWindow((uint)existing.Id);
                        AllowSetForegroundWindow(ASFW_ANY);
                    }
                    catch {}

                    if (hWnd != IntPtr.Zero)
                    {
                        COPYDATASTRUCT cds;
                        cds.dwData = IntPtr.Zero;
                        cds.lpData = fullArgs;
                        cds.cbData = (fullArgs.Length + 1) * 2;
                        IntPtr sendResult = SendMessageTimeout(hWnd, WM_COPYDATA, IntPtr.Zero, ref cds, SMTO_ABORTIFHUNG, ACTIVATION_MESSAGE_TIMEOUT_MS, out _);
                        if (sendResult == IntPtr.Zero)
                        {
                            int error = Marshal.GetLastWin32Error();
                            try { File.AppendAllText(dbgPath, $"[{DateTime.Now}] WM_COPYDATA delivery failed: Win32Error={error}\n"); } catch {}
                        }
                    }
                    else
                    {
                        try { File.AppendAllText(dbgPath, $"[{DateTime.Now}] Main window not found for PID {existing.Id}; activation was not delivered.\n"); } catch {}
                    }
                }

                // Eğer kapatma komutuysa, mesaj iletildikten sonra tüm backend veya kalan haytool süreçlerini garantiye al
                if (isExitReq)
                {
                    try
                    {
                        foreach (var p in processes.Where(p => p.Id != current.Id))
                        {
                            if (!p.HasExited && !p.WaitForExit(5000)) p.Kill();
                        }
                    }
                    catch {}
                    try
                    {
                        foreach (var processName in new[] { "Multimedia HaYTooL Backend", "HaYTool-Backend" })
                        {
                            foreach (var bp in Process.GetProcessesByName(processName))
                            {
                                if (!bp.HasExited) bp.Kill();
                            }
                        }
                    }
                    catch {}
                }
            }
            catch {}

            // İkinci kopyayı derhal sonlandır
            Environment.Exit(0);
            return;
        }

        base.OnStartup(e);
        string logPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
        try { File.AppendAllText(logPath, $"[{DateTime.Now}] App.OnStartup fired.\n"); } catch {}

        AppDomain.CurrentDomain.UnhandledException += (s, args) =>
        {
            try { File.AppendAllText(logPath, $"[{DateTime.Now}] [CRASH AppDomain] {args.ExceptionObject}\n"); } catch {}
        };

        DispatcherUnhandledException += (s, args) =>
        {
            try { File.AppendAllText(logPath, $"[{DateTime.Now}] [CRASH Dispatcher] {args.Exception}\n"); } catch {}
        };

        TaskScheduler.UnobservedTaskException += (s, args) =>
        {
            try { File.AppendAllText(logPath, $"[{DateTime.Now}] [CRASH Task] {args.Exception}\n"); } catch {}
            try { args.SetObserved(); } catch {}
        };

        bool isSilent = TrayManager.IsSilentMode(e.Args);
        bool silentCookieMode = e.Args != null && e.Args.Any(a => a.Equals("--silent-cookie-refresh", StringComparison.OrdinalIgnoreCase) || a.Equals("REFRESH_COOKIES", StringComparison.OrdinalIgnoreCase));
        bool isTrayOnly = e.Args != null && e.Args.Any(a => a.Equals("--tray-only", StringComparison.OrdinalIgnoreCase) || a.Equals("--minimized", StringComparison.OrdinalIgnoreCase) || a.Equals("/minimized", StringComparison.OrdinalIgnoreCase));
        string? startupCliCmd = (e.Args != null && e.Args.Length > 0) ? ResolveEffectiveCliCommand(rawArgs) : null;

        if (!string.IsNullOrEmpty(rawArgs) &&
            (rawArgs.StartsWith("haytool://open-stream", StringComparison.OrdinalIgnoreCase) ||
             rawArgs.StartsWith("haytool://download", StringComparison.OrdinalIgnoreCase)))
        {
            _ = HandleExtensionProtocolAsync(rawArgs, waitForBackend: true);
        }

        // Uygulama kapalıyken geçersiz/bilinmeyen CLI komutu girildiyse veya pano boşsa pencere açmadan çık
        if (e.Args != null && e.Args.Length > 0 && startupCliCmd != null && startupCliCmd.Length == 0)
        {
            if (_instanceMutex != null) { try { _instanceMutex.ReleaseMutex(); } catch {} _instanceMutex.Dispose(); _instanceMutex = null; }
            Environment.Exit(1);
            return;
        }
        if (e.Args != null && e.Args.Length > 0 && !isSilent && !silentCookieMode && !isTrayOnly && startupCliCmd == null && !TrayManager.IsKnownUiOrLaunchArg(rawArgs))
        {
            WriteCliConsoleOutput(TrayManager.BuildUnknownCliCommandMessage(rawArgs));
            if (_instanceMutex != null) { try { _instanceMutex.ReleaseMutex(); } catch {} _instanceMutex.Dispose(); _instanceMutex = null; }
            Environment.Exit(1);
            return;
        }

        RootWindow = new MainWindow();
        MainWindow mainWindow = RootWindow;
        this.MainWindow = mainWindow;

        bool isJumpListRoute = e.Args != null && e.Args.Length > 0 && rawArgs.StartsWith("/") && !isTrayOnly && !silentCookieMode && !isSilent;

        // Kullanıcı doğrudan exe'yi çalıştırdığında (sessiz/tepsi/CLI başlatma parametresi yoksa) arayüz açılır.
        // Yalnızca Windows başlangıcı veya arka plan parametrelerinde autoOpenBrowser kontrol edilir.
        bool autoOpen = TrayManager.GetAutoOpenBrowserSetting();
        string pref = TrayManager.GetDoubleClickActionSetting();

        bool shouldOpenUI = !isSilent && !silentCookieMode && !isTrayOnly && startupCliCmd == null && (isJumpListRoute || autoOpen || pref == "player" || (e.Args == null || e.Args.Length == 0));

        if (shouldOpenUI)
        {
            mainWindow.OpenInitialUI(isJumpListRoute ? rawArgs : null);
        }
        else
        {
            // Sessiz veya arka planda çalışırken WPF penceresini ve mesaj döngüsünü tamamen başlatıp gizli tut
            mainWindow.Opacity = 0;
            mainWindow.ShowInTaskbar = false;
            mainWindow.Show();
            mainWindow.Hide();
            mainWindow.Opacity = 1;
            mainWindow.ShowInTaskbar = true;

            if (!string.IsNullOrEmpty(startupCliCmd))
            {
                string cmdToRun = startupCliCmd;
                ThreadPool.QueueUserWorkItem(_ =>
                {
                    for (int i = 0; i < 20; i++)
                    {
                        Thread.Sleep(500);
                        if (TrayManager.TrySendHttpCliCommandStatic(cmdToRun, out string replyMsg, out bool _))
                        {
                            WriteCliConsoleOutput(replyMsg);
                            break;
                        }
                    }
                });
            }
        }
    }

    protected override void OnExit(ExitEventArgs e)
    {
        if (_instanceMutex != null)
        {
            try { _instanceMutex.ReleaseMutex(); } catch {}
            _instanceMutex.Dispose();
            _instanceMutex = null;
        }

        string logPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
        try { File.AppendAllText(logPath, $"[{DateTime.Now}] App.OnExit fired! ExitCode={e.ApplicationExitCode}\n"); } catch {}
        base.OnExit(e);
    }
}
