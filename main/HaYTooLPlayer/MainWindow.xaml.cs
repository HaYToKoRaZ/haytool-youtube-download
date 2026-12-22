using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using Microsoft.Web.WebView2.Core;
using Application = System.Windows.Application;
using MessageBox = System.Windows.MessageBox;

namespace HaYTooLPlayer
{
    public partial class MainWindow : Window
    {
        private bool isSilentCookieRefresh = false;
        private TrayManager? _trayManager;
        private bool _isHookAdded = false;
        private WindowState _previousWindowState = WindowState.Maximized;
        private string? _unloadedUrl = null;
        private bool _uiUnloaded = false;
        private string? _pendingPlayVideoId = null;
        internal bool _isCustomTitlebarActive = false;

        public MainWindow()
        {
            InitializeComponent();

            this.StateChanged += (s, e) =>
            {
                UpdateWindowPaddingForMaximized();
                bool isMax = (this.WindowState == WindowState.Maximized);
                try
                {
                    webView?.CoreWebView2?.ExecuteScriptAsync($"window.onWindowStateChanged && window.onWindowStateChanged({isMax.ToString().ToLower()});");
                }
                catch {}
            };

            try
            {
                bool useCustomTitlebar = false;
                string iniPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "configwin.ini");
                if (File.Exists(iniPath))
                {
                    foreach (string line in File.ReadAllLines(iniPath))
                    {
                        int eq = line.IndexOf('=');
                        if (eq != -1 && string.Equals(line.Substring(0, eq).Trim(), "customTitlebar", StringComparison.OrdinalIgnoreCase))
                        {
                            useCustomTitlebar = string.Equals(line.Substring(eq + 1).Trim(), "true", StringComparison.OrdinalIgnoreCase);
                            break;
                        }
                    }
                }
                if (useCustomTitlebar) ApplyCustomTitlebar(true);
            }
            catch {}

            string debugLogFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
            this.Closed += (s, e) => { try { File.AppendAllText(debugLogFile, $"[{DateTime.Now}] Window.Closed fired!\n"); } catch {} };
            AppDomain.CurrentDomain.ProcessExit += (s, e) => { try { File.AppendAllText(debugLogFile, $"[{DateTime.Now}] ProcessExit fired!\n"); } catch {} };

            string[] args = Environment.GetCommandLineArgs();
            foreach (var arg in args)
            {
                if (arg.Equals("--silent-cookie-refresh", StringComparison.OrdinalIgnoreCase) || arg.Equals("REFRESH_COOKIES", StringComparison.OrdinalIgnoreCase))
                {
                    isSilentCookieRefresh = true;
                    break;
                }
            }

            try { File.AppendAllText(debugLogFile, $"[{DateTime.Now}] Ctor: isSilent={isSilentCookieRefresh}, Args={string.Join(" ", args)}\n"); } catch {}

            if (isSilentCookieRefresh)
            {
                this.ShowInTaskbar = false;
                this.Visibility = Visibility.Hidden;
                this.Width = 0;
                this.Height = 0;
                this.WindowStyle = WindowStyle.None;

                // Emniyet zaman aşımı: En geç 15 saniye içinde sessiz çerez yenileme süreci sonlandırılmalıdır
                var silentTimeoutTimer = new System.Windows.Threading.DispatcherTimer();
                silentTimeoutTimer.Interval = TimeSpan.FromSeconds(15);
                silentTimeoutTimer.Tick += (s, e) =>
                {
                    silentTimeoutTimer.Stop();
                    try { File.AppendAllText(debugLogFile, $"[{DateTime.Now}] SilentTimeoutTimer fired, shutting down.\n"); } catch {}
                    try { Application.Current.Shutdown(); } catch { }
                };
                silentTimeoutTimer.Start();
            }
            else
            {
                this.WindowState = WindowState.Maximized;
                _previousWindowState = WindowState.Maximized;

                this.StateChanged += (s, e) =>
                {
                    if (this.WindowState != WindowState.Minimized)
                    {
                        _previousWindowState = this.WindowState;
                    }
                };

                StartCookieKeepaliveTimer();
                // Kapatıldığında uygulamayı öldürmek yerine tepsiye gizle (unloadUiOnHide açıksa arayüzü uyut)
                this.Closing += async (s, e) =>
                {
                    e.Cancel = true;
                    if (this.WindowState != WindowState.Minimized)
                    {
                        _previousWindowState = this.WindowState;
                    }
                    await HideToTrayAsync();
                };

                // Tepsi Yöneticisini Başlat
                _trayManager = new TrayManager(this);
            }

            // Pencere doğrudan gösterilmediğinde bile HWND ve Win32 WndProc hook'unun hazır olmasını sağla
            IntPtr handle = new WindowInteropHelper(this).EnsureHandle();
            try
            {
                string hwndFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".player_hwnd");
                File.WriteAllText(hwndFile, handle.ToString());
            }
            catch {}
            try
            {
                HwndSource? source = HwndSource.FromHwnd(handle);
                if (source != null && !_isHookAdded)
                {
                    source.AddHook(new HwndSourceHook(WndProc));
                    _isHookAdded = true;
                }
            }
            catch {}

            _ = InitializeAsync();
        }

        public void ApplyCustomTitlebar(bool enable)
        {
            Dispatcher.Invoke(() =>
            {
                _isCustomTitlebarActive = enable;

                // Tam ekrandayken WindowChrome ve kenarlık manipülasyonu yapılamaz (video tam ekranının bozulmasını önler)
                if (_webFullScreenState.IsFullScreen)
                {
                    return;
                }

                bool hasChrome = System.Windows.Shell.WindowChrome.GetWindowChrome(this) != null;
                if (enable)
                {
                    if (!hasChrome)
                    {
                        var chrome = new System.Windows.Shell.WindowChrome
                        {
                            CaptionHeight = 0,
                            CornerRadius = new CornerRadius(0),
                            GlassFrameThickness = new Thickness(0),
                            ResizeBorderThickness = new Thickness(6),
                            UseAeroCaptionButtons = false
                        };
                        System.Windows.Shell.WindowChrome.SetWindowChrome(this, chrome);
                    }
                }
                else
                {
                    if (hasChrome)
                    {
                        System.Windows.Shell.WindowChrome.SetWindowChrome(this, null);
                    }
                }
                UpdateWindowPaddingForMaximized();
            });
        }

        public void UpdateWindowPaddingForMaximized()
        {
            if (_webFullScreenState.IsFullScreen)
            {
                this.BorderThickness = new Thickness(0);
                if (webViewBorder != null)
                {
                    webViewBorder.Margin = new Thickness(0);
                    webViewBorder.BorderThickness = new Thickness(0);
                }
                return;
            }

            if (_isCustomTitlebarActive && System.Windows.Shell.WindowChrome.GetWindowChrome(this) != null)
            {
                if (this.WindowState == WindowState.Maximized)
                {
                    this.BorderThickness = new Thickness(
                        SystemParameters.WindowResizeBorderThickness.Left + 2,
                        SystemParameters.WindowResizeBorderThickness.Top + 2,
                        SystemParameters.WindowResizeBorderThickness.Right + 2,
                        SystemParameters.WindowResizeBorderThickness.Bottom + 2
                    );
                    if (webViewBorder != null)
                    {
                        webViewBorder.Margin = new Thickness(0);
                        webViewBorder.BorderThickness = new Thickness(0);
                    }
                }
                else
                {
                    this.BorderThickness = new Thickness(0);
                    if (webViewBorder != null)
                    {
                        webViewBorder.Margin = new Thickness(6);
                        webViewBorder.BorderThickness = new Thickness(1);
                        webViewBorder.BorderBrush = new System.Windows.Media.SolidColorBrush(
                            (System.Windows.Media.Color)System.Windows.Media.ColorConverter.ConvertFromString("#3a355a")
                        );
                    }
                }
            }
            else
            {
                this.BorderThickness = new Thickness(0);
                if (webViewBorder != null)
                {
                    webViewBorder.Margin = new Thickness(0);
                    webViewBorder.BorderThickness = new Thickness(0);
                }
            }
        }

        public TrayManager? Tray => _trayManager;

        public void OpenInitialUI(string? initialPath = null)
        {
            try
            {
                string route = string.IsNullOrWhiteSpace(initialPath) ? "/downlist" : initialPath;
                string pref = TrayManager.GetDoubleClickActionSetting();
                if (pref == "player")
                {
                    BringWindowToFront(route);
                }
                else
                {
                    _trayManager?.ExecutePreferredOpenAction(route);
                }
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine($"[MainWindow] OpenInitialUI error: {ex.Message}");
            }
        }

        private void StartCookieKeepaliveTimer()
        {
            // Ana oynatıcı penceresinin (HaYTooLPlayer_Main) mevcut cookies.txt dosyasını her 15 dakikada bir
            // bayat/döndürülmüş çerezlerle ezmesi engellendi. Çerezler yalnızca izole oturum penceresinden
            // (HaYTooLPlayer_Auth -> youtube.com/robots.txt) dondurulmuş olarak dışa aktarılır.
        }

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("kernel32.dll")]
        private static extern bool SetProcessWorkingSetSize(IntPtr proc, int min, int max);

        private const int SW_MAXIMIZE = 3;
        private const int SW_SHOW = 5;

        public static string ReadIniSetting(string key, string defaultVal)
        {
            try
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
                string parentDir = Path.GetDirectoryName(baseDir) ?? baseDir;
                string iniPath = Path.Combine(baseDir, "configwin.ini");
                if (!File.Exists(iniPath))
                {
                    iniPath = Path.Combine(parentDir, "configwin.ini");
                }
                if (File.Exists(iniPath))
                {
                    foreach (var line in File.ReadLines(iniPath))
                    {
                        var trimmed = line.Trim();
                        if (string.IsNullOrEmpty(trimmed) || trimmed.StartsWith(";") || trimmed.StartsWith("#") || trimmed.StartsWith("[")) continue;
                        int eqIdx = trimmed.IndexOf('=');
                        if (eqIdx > 0)
                        {
                            string k = trimmed.Substring(0, eqIdx).Trim();
                            if (k.Equals(key, StringComparison.OrdinalIgnoreCase))
                            {
                                string v = trimmed.Substring(eqIdx + 1).Trim();
                                if (!string.IsNullOrEmpty(v)) return v;
                            }
                        }
                    }
                }
            }
            catch {}
            return defaultVal;
        }

        public async System.Threading.Tasks.Task HideToTrayAsync()
        {
            try
            {
                await SyncYouTubeCookiesToFileAsync();
                bool unloadUi = !ReadIniSetting("unloadUiOnHide", "true").Equals("false", StringComparison.OrdinalIgnoreCase);
                if (unloadUi && webView?.CoreWebView2 != null)
                {
                    string currentSrc = webView.Source?.ToString() ?? "";
                    if (!string.IsNullOrEmpty(currentSrc) && !currentSrc.StartsWith("about:blank", StringComparison.OrdinalIgnoreCase))
                    {
                        _unloadedUrl = currentSrc;
                    }
                    _uiUnloaded = true;
                    webView.CoreWebView2.Navigate("about:blank");
                    try
                    {
                        webView.CoreWebView2.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Low;
                    }
                    catch {}
                    await System.Threading.Tasks.Task.Delay(300);
                    try
                    {
                        await webView.CoreWebView2.TrySuspendAsync();
                    }
                    catch {}
                }
            }
            catch {}
            this.Hide();
            try
            {
                GC.Collect();
                GC.WaitForPendingFinalizers();
                SetProcessWorkingSetSize(Process.GetCurrentProcess().Handle, -1, -1);
            }
            catch {}
        }

        public bool RestoreUiIfUnloaded(string? targetPath = null)
        {
            try
            {
                if (webView?.CoreWebView2 != null)
                {
                    string currentSrc = webView.Source?.ToString() ?? "";
                    if (_uiUnloaded || currentSrc.StartsWith("about:blank", StringComparison.OrdinalIgnoreCase))
                    {
                        _uiUnloaded = false;
                        try
                        {
                            webView.CoreWebView2.MemoryUsageTargetLevel = CoreWebView2MemoryUsageTargetLevel.Normal;
                        }
                        catch {}

                        string baseUrl = GetAppUrl().TrimEnd('/');
                        string restoreUrl;
                        if (!string.IsNullOrEmpty(targetPath) && targetPath != "/downlist" && targetPath != "/")
                        {
                            if (targetPath.StartsWith("haytool://play/", StringComparison.OrdinalIgnoreCase) ||
                                targetPath.StartsWith("haytool:play/", StringComparison.OrdinalIgnoreCase) ||
                                targetPath.StartsWith("/play/", StringComparison.OrdinalIgnoreCase))
                            {
                                string vidId = targetPath.Replace("haytool://play/", "", StringComparison.OrdinalIgnoreCase)
                                                         .Replace("haytool:play/", "", StringComparison.OrdinalIgnoreCase)
                                                         .Replace("/play/", "", StringComparison.OrdinalIgnoreCase)
                                                         .Trim().TrimEnd('/');
                                vidId = System.Text.RegularExpressions.Regex.Replace(vidId, @"[^a-zA-Z0-9_\-]", "");
                                _pendingPlayVideoId = vidId;
                                restoreUrl = baseUrl + "/downloaded?play=" + vidId;
                            }
                            else if (targetPath.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || targetPath.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                            {
                                restoreUrl = targetPath;
                            }
                            else
                            {
                                restoreUrl = baseUrl + (targetPath.StartsWith("/") ? targetPath : "/" + targetPath);
                            }
                        }
                        else if (!string.IsNullOrEmpty(_unloadedUrl) && !_unloadedUrl.StartsWith("about:blank", StringComparison.OrdinalIgnoreCase))
                        {
                            restoreUrl = _unloadedUrl;
                        }
                        else
                        {
                            restoreUrl = baseUrl + "/downlist";
                        }

                        webView.CoreWebView2.Navigate(restoreUrl);
                        return true;
                    }
                }
            }
            catch {}
            return false;
        }

        public void BringWindowToFront(string? targetPath = null)
        {
            try
            {
                _trayManager?.EnsureTrayVisible();
                this.ShowInTaskbar = true;
                this.Opacity = 1;
                this.Show();

                WindowState targetState = (_previousWindowState == WindowState.Minimized) ? WindowState.Maximized : _previousWindowState;
                this.WindowState = targetState;

                IntPtr handle = new System.Windows.Interop.WindowInteropHelper(this).Handle;
                if (handle != IntPtr.Zero)
                {
                    if (targetState == WindowState.Maximized)
                    {
                        ShowWindow(handle, SW_MAXIMIZE);
                    }
                    else
                    {
                        ShowWindow(handle, SW_SHOW);
                    }
                    SetForegroundWindow(handle);
                }
                this.Activate();
                this.Focus();
                RestoreUiIfUnloaded(targetPath);
            }
            catch {}
        }

        private const int WM_COPYDATA = 0x004A;

        [StructLayout(LayoutKind.Sequential)]
        public struct COPYDATASTRUCT
        {
            public IntPtr dwData;
            public int cbData;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string lpData;
        }

        private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
        {
            if (msg == WM_COPYDATA)
            {
                try
                {
                    COPYDATASTRUCT cds = Marshal.PtrToStructure<COPYDATASTRUCT>(lParam);
                    string path = cds.lpData;
                    string debugLogFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
                    try { File.AppendAllText(debugLogFile, $"[{DateTime.Now}] WndProc WM_COPYDATA received: '{path}'\n"); } catch {}
                    if (!string.IsNullOrEmpty(path))
                    {
                        this.Dispatcher.Invoke(() =>
                        {
                            if (path == "REFRESH_COOKIES" || path == "--silent-cookie-refresh" || path.Equals("silent", StringComparison.OrdinalIgnoreCase) || path.Equals("--silent", StringComparison.OrdinalIgnoreCase) || path.Equals("/silent", StringComparison.OrdinalIgnoreCase))
                            {
                                if (path == "REFRESH_COOKIES" || path == "--silent-cookie-refresh")
                                {
                                    // Gizli 2. WebView2 penceresi açıp tüm youtube.com SPA'sını yüklemek yerine
                                    // mevcut profilin CookieManager'ından doğrudan sıfır CPU/RAM yüküyle çerezleri senkronize et
                                    _ = SyncYouTubeCookiesToFileAsync();
                                }
                                return;
                            }

                            string lowerCmd = path.Trim().ToLowerInvariant();
                            if (lowerCmd == "exit" || lowerCmd == "stop" || lowerCmd == "quit" || lowerCmd == "kill" || lowerCmd == "close" || lowerCmd == "--exit" || lowerCmd == "--stop" || lowerCmd == "/exit" || lowerCmd == "/stop")
                            {
                                _trayManager?.ExitApplication();
                                return;
                            }

                            if (lowerCmd == "hide" || lowerCmd == "min" || lowerCmd == "minimize" || lowerCmd == "--hide" || lowerCmd == "/hide" || lowerCmd == "--min" || lowerCmd == "/min" || lowerCmd == "--minimize" || lowerCmd == "/minimize")
                            {
                                _trayManager?.EnsureTrayVisible();
                                _ = HideToTrayAsync();
                                return;
                            }

                            if (lowerCmd == "show" || lowerCmd == "open" || lowerCmd == "gui" || lowerCmd == "--show" || lowerCmd == "/show" || lowerCmd == "--open" || lowerCmd == "/open" || lowerCmd == "--gui" || lowerCmd == "/gui")
                            {
                                BringWindowToFront();
                                return;
                            }

                            if (lowerCmd == "tray" || lowerCmd == "--tray" || lowerCmd == "/tray" || lowerCmd == "--tray-only" || lowerCmd == "/tray-only")
                            {
                                _trayManager?.EnsureTrayVisible();
                                return;
                            }

                            if (lowerCmd == "paste" || lowerCmd == "pano" || lowerCmd == "clipboard" || lowerCmd == "--paste" || lowerCmd == "/paste")
                            {
                                _trayManager?.PasteAndDownloadCommand(openQueueWindow: false, silentOnError: false);
                                return;
                            }

                            if (TrayManager.IsHeadlessCliCommand(path))
                            {
                                _trayManager?.SendCommandToNode(path.Trim());
                                return;
                            }

                            // Tepsi, Ayarlar veya harici tarayıcıdan gelen oturum açma / kapatma sinyalleri
                            // ana pencereyi öne getirmeden doğrudan izole oturum yöneticisinde işlenir.
                            if (path == "LOGOUT" || path == "/logout" || path == "/logout-youtube")
                            {
                                _ = ClearYouTubeSessionAsync();
                                return;
                            }

                            if (path == "AUTO_YOUTUBE_LOGIN")
                            {
                                try
                                {
                                    string dbgPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
                                    File.AppendAllText(dbgPath, $"[{DateTime.Now}] [AutoCookie] AUTO_YOUTUBE_LOGIN alındı; görünmez oturum yenileme başlatılıyor.\n");
                                }
                                catch {}
                                OpenYouTubeCookieWindow(null, isBackgroundStartup: true, isAutoRecovery: true);
                                return;
                            }

                            if (path.Contains("accounts.google.com", StringComparison.OrdinalIgnoreCase))
                            {
                                OpenYouTubeCookieWindow(path, isBackgroundStartup: false);
                                return;
                            }

                            // Kullanıcı normal olarak uygulamayı açtı veya kısayola çift tıkladı:
                            _trayManager?.EnsureTrayVisible();
                            bool wasUnloaded = _uiUnloaded || (webView?.Source != null && webView.Source.ToString().StartsWith("about:blank", StringComparison.OrdinalIgnoreCase));
                            BringWindowToFront(path);

                            // 2. Eğer pencere henüz hiç açılmamışsa (silent moddaysa):
                            if (!this.IsVisible)
                            {
                                OpenInitialUI();
                                return;
                            }

                            if (this.WindowState == WindowState.Minimized || this.WindowState == WindowState.Normal)
                            {
                                this.WindowState = WindowState.Maximized;
                            }
                            this.Show();
                            this.Activate();
                            this.Focus();

                            if (webView != null && webView.CoreWebView2 != null)
                            {
                                if (path == "LOGOUT" || path == "/logout" || path == "/logout-youtube")
                                {
                                    _ = ClearYouTubeSessionAsync();
                                    return;
                                }

                                // Bildirim tıklaması veya protokol üzerinden video oynatma isteği: haytool://play/{videoId} veya /play/{videoId}
                                if (path.StartsWith("haytool://play/", StringComparison.OrdinalIgnoreCase) ||
                                    path.StartsWith("haytool:play/", StringComparison.OrdinalIgnoreCase) ||
                                    path.StartsWith("/play/", StringComparison.OrdinalIgnoreCase))
                                {
                                    string vidId = path.Replace("haytool://play/", "", StringComparison.OrdinalIgnoreCase)
                                                       .Replace("haytool:play/", "", StringComparison.OrdinalIgnoreCase)
                                                       .Replace("/play/", "", StringComparison.OrdinalIgnoreCase)
                                                       .Trim().TrimEnd('/');
                                    // Sadece güvenli harf/rakam/altçizgi/tire karakterlerini kabul et
                                    vidId = System.Text.RegularExpressions.Regex.Replace(vidId, @"[^a-zA-Z0-9_\-]", "");
                                    if (!string.IsNullOrEmpty(vidId))
                                    {
                                        if (wasUnloaded)
                                        {
                                            _pendingPlayVideoId = vidId;
                                            return;
                                        }
                                        string playScript = $"if(typeof window.playVideoEmbedded==='function'){{window.playVideoEmbedded('{vidId}');}}";
                                        webView.CoreWebView2.ExecuteScriptAsync(playScript);
                                        return;
                                    }
                                }

                                // Oynatıcı zaten açık durumdayken çift tıklanırsa (varsayılan /downlist tetiklenirse) 
                                // sayfa değiştirilmez, sadece pencere öne getirilir (video kesilmez).
                                if (path == "/downlist")
                                {
                                    return;
                                }

                                // Tepsi veya Ayarlar'dan "YouTube'da Oturum Aç" tıklandığında ana pencere video/indirme 
                                // sayfasında kalsın, oturum sayfası doğrudan minimal oturum penceresinde açılsın
                                if (path.Contains("accounts.google.com") || path.Contains("youtube.com"))
                                {
                                    OpenYouTubeCookieWindow(path, isBackgroundStartup: false);
                                    return;
                                }

                                // Tepsi menüsünden SPA sekme yönlendirmeleri: tam sayfa navigate yapmak yerine
                                // JavaScript switchTab() çağrısı kullan — video mini oynatıcıya geçer, kesilmez.
                                string? tabName = null;
                                if (path == "/settings") tabName = "settings";
                                else if (path == "/home") tabName = "history";
                                else if (path == "/channels") tabName = "channels";
                                else if (path == "/download" || path == "/queue") tabName = "queue";
                                else if (path == "/downloaded") tabName = "downloaded";
                                else if (path == "/downloader") tabName = "downloader";
                                else if (path == "/iptv") tabName = "iptv";
                                else if (path == "/tools") tabName = "tools";
                                else if (path == "/webstream" || path == "/watch") tabName = "webstream";

                                if (tabName != null)
                                {
                                    if (wasUnloaded) return;
                                    string script = $"if(typeof window.switchTab==='function'){{window.switchTab('{tabName}');}}";
                                    webView.CoreWebView2.ExecuteScriptAsync(script);
                                    return;
                                }

                                string url;
                                if (path.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || path.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                                {
                                    url = path;
                                }
                                else
                                {
                                    url = GetAppUrl().TrimEnd('/') + (path.StartsWith("/") ? path : "/" + path);
                                }

                                webView.CoreWebView2.Navigate(url);
                            }
                        });
                    }
                }
                catch {}
                handled = true;
            }
            return IntPtr.Zero;
        }

        public void NavigatePath(string path)
        {
            if (string.IsNullOrEmpty(path)) return;
            // Varsayılan tepsi açılışında (/downlist veya /) oynatılan videoyu asla kesme
            if (path == "/downlist" || path == "/") return;

            if (webView != null && webView.CoreWebView2 != null)
            {
                if (RestoreUiIfUnloaded(path)) return;

                if (path.StartsWith("haytool://play/", StringComparison.OrdinalIgnoreCase) ||
                    path.StartsWith("haytool:play/", StringComparison.OrdinalIgnoreCase) ||
                    path.StartsWith("/play/", StringComparison.OrdinalIgnoreCase))
                {
                    string vidId = path.Replace("haytool://play/", "", StringComparison.OrdinalIgnoreCase)
                                       .Replace("haytool:play/", "", StringComparison.OrdinalIgnoreCase)
                                       .Replace("/play/", "", StringComparison.OrdinalIgnoreCase)
                                       .Trim().TrimEnd('/');
                    vidId = System.Text.RegularExpressions.Regex.Replace(vidId, @"[^a-zA-Z0-9_\-]", "");
                    if (!string.IsNullOrEmpty(vidId))
                    {
                        string playScript = $"if(typeof window.playVideoEmbedded==='function'){{window.playVideoEmbedded('{vidId}');}}";
                        webView.CoreWebView2.ExecuteScriptAsync(playScript);
                        return;
                    }
                }

                string? tabName = null;
                if (path == "/settings") tabName = "settings";
                else if (path == "/home") tabName = "history";
                else if (path == "/channels") tabName = "channels";
                else if (path == "/download" || path == "/queue") tabName = "queue";
                else if (path == "/downloaded") tabName = "downloaded";
                else if (path == "/downloader") tabName = "downloader";
                else if (path == "/iptv") tabName = "iptv";
                else if (path == "/tools") tabName = "tools";
                else if (path == "/webstream" || path == "/watch") tabName = "webstream";

                if (tabName != null)
                {
                    string script = $"if(typeof window.switchTab==='function'){{window.switchTab('{tabName}');}}";
                    webView.CoreWebView2.ExecuteScriptAsync(script);
                    return;
                }

                string url;
                if (path.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || path.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                {
                    url = path;
                }
                else
                {
                    url = GetAppUrl().TrimEnd('/') + (path.StartsWith("/") ? path : "/" + path);
                }

                webView.CoreWebView2.Navigate(url);
            }
        }

        private async Task InitializeAsync()
        {
            // Arka plan sunucusunun açık olduğundan emin ol
            EnsureBackendRunning();

            try
            {
                // CoreWebView2Environment ile otomatik oynatma politikasını ve donanım/yazılım render kipini yapılandır
                string profileName = isSilentCookieRefresh ? "HaYTooLPlayer_Silent" : "HaYTooLPlayer_Main";
                string userDataFolder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), profileName);
                bool useCpuRender = ReadIniSetting("playerGpuMode", "gpu").Equals("cpu", StringComparison.OrdinalIgnoreCase);
                string browserArgs = useCpuRender
                    ? "--autoplay-policy=no-user-gesture-required --disable-gpu --disable-gpu-compositing --disable-accelerated-video-decode"
                    : "--autoplay-policy=no-user-gesture-required";
                var options = new Microsoft.Web.WebView2.Core.CoreWebView2EnvironmentOptions(browserArgs);
                var env = await Microsoft.Web.WebView2.Core.CoreWebView2Environment.CreateAsync(null, userDataFolder, options);

                // WebView2 Başlat
                await webView.EnsureCoreWebView2Async(env);
#if DEBUG
                webView.CoreWebView2.Settings.AreDevToolsEnabled = true;
#else
                webView.CoreWebView2.Settings.AreDevToolsEnabled = ReadIniSetting("devToolsEnabled", "false").Equals("true", StringComparison.OrdinalIgnoreCase);
#endif
                // Türkçe Açıklama: Masaüstü uygulamasında yerel diskteki videoları Node.js stream olmadan doğrudan okuyabilmek için sanal ana bilgisayar eşlemesi
                try
                {
                    foreach (string drive in Directory.GetLogicalDrives())
                    {
                        if (string.IsNullOrEmpty(drive) || drive.Length < 1) continue;
                        string driveLetter = drive.Substring(0, 1).ToLowerInvariant();
                        if (char.IsLetter(driveLetter[0]) && Directory.Exists(drive))
                        {
                            webView.CoreWebView2.SetVirtualHostNameToFolderMapping(
                                $"haytool-{driveLetter}.local",
                                drive,
                                Microsoft.Web.WebView2.Core.CoreWebView2HostResourceAccessKind.Allow);
                        }
                    }
                }
                catch {}

                string debugLogFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
                try
                {
                    if (File.Exists(debugLogFile) && new FileInfo(debugLogFile).Length > 2 * 1024 * 1024)
                    {
                        File.WriteAllText(debugLogFile, $"[{DateTime.Now}] Log boyutu 2 MB sınırını aştığı için sıfırlandı.\n");
                    }
                    File.AppendAllText(debugLogFile, $"[{DateTime.Now}] WebView2 Initialized.\n");
                }
                catch {}

                // JavaScript Hata Loglarını Yakala (console.log IPC yükünü kaldır, yalnızca gerçek hataları yaz)
                await webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(@"
                    (function() {
                        window.__IS_HAYTOOL_DESKTOP__ = true;
                        const sendLog = (type, msg) => {
                            try {
                                if (window.chrome && window.chrome.webview) {
                                    window.chrome.webview.postMessage({ type, msg });
                                }
                            } catch(e) {}
                        };
                        const origErr = console.error;
                        console.error = function(...args) {
                            origErr.apply(console, args);
                            sendLog('error', args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' '));
                        };
                        window.addEventListener('error', function(e) {
                            sendLog('uncaught_error', e.message + ' at ' + e.filename + ':' + e.lineno);
                        });
                        window.addEventListener('unhandledrejection', function(e) {
                            sendLog('unhandled_rejection', String(e.reason));
                        });
                    })();
                ");

                webView.CoreWebView2.WebMessageReceived += (s, e) =>
                {
                    try
                    {
                        string rawMsg = e.TryGetWebMessageAsString();
                        File.AppendAllText(debugLogFile, $"[{DateTime.Now}] [JS_LOG] {rawMsg}\n");
                    }
                    catch {}
                };

                // JavaScript Köprüsünü (Bridge) Kaydet
                webView.CoreWebView2.AddHostObjectToScript("playerBridge", new PlayerBridge(this));

                // Tam ekran taleplerini dinle
                webView.CoreWebView2.ContainsFullScreenElementChanged += WebCoreWebView2_ContainsFullScreenElementChanged;

                // Dış bağlantıları varsayılan tarayıcıda açmak için dinleyiciler
                webView.CoreWebView2.NavigationStarting += CoreWebView2_NavigationStarting;
                webView.CoreWebView2.NewWindowRequested += CoreWebView2_NewWindowRequested;

                // Sayfa yükleme tamamlandı olayı
                webView.CoreWebView2.NavigationCompleted += (s, e) =>
                {
                    try
                    {
                        File.AppendAllText(debugLogFile, $"[{DateTime.Now}] NavCompleted: Success={e.IsSuccess}\n");
                        bool isMax = (this.WindowState == WindowState.Maximized);
                        webView?.CoreWebView2?.ExecuteScriptAsync($"window.onWindowStateChanged && window.onWindowStateChanged({isMax.ToString().ToLower()});");
                    }
                    catch {}

                    if (isSilentCookieRefresh)
                    {
                        System.Threading.Tasks.Task.Run(async () =>
                        {
                            await System.Threading.Tasks.Task.Delay(2000);
                            await this.Dispatcher.InvokeAsync(() => SyncYouTubeCookiesToFileAsync());
                            await System.Threading.Tasks.Task.Delay(1500);
                            this.Dispatcher.Invoke(() => Application.Current.Shutdown());
                        });
                    }
                    else
                    {
                        // Normal arayüz açılışında UI thread'i kilitlemeden arka planda çerezleri kontrol et
                        // (Gizli 2. WebView2 penceresi RAM sıçramasına yol açtığı için kaldırıldı; çerezler doğrudan CookieManager'dan okunur)
                        System.Threading.Tasks.Task.Run(async () =>
                        {
                            await System.Threading.Tasks.Task.Delay(4000);
                            this.Dispatcher.Invoke(() => { _ = SyncYouTubeCookiesToFileAsync(); });
                        });
                    }

                    if (e.IsSuccess && !string.IsNullOrEmpty(_pendingPlayVideoId))
                    {
                        string vToPlay = _pendingPlayVideoId;
                        _pendingPlayVideoId = null;
                        this.Dispatcher.InvokeAsync(async () =>
                        {
                            await System.Threading.Tasks.Task.Delay(500);
                            string playScript = $"if(typeof window.playVideoEmbedded==='function'){{window.playVideoEmbedded('{vToPlay}');}}";
                            webView?.CoreWebView2?.ExecuteScriptAsync(playScript);
                        });
                    }
                };

                // Eğer sessiz arka plan çerez yenileme modundaysak, YouTube ana sayfasına yönlendir.
                // Sayfa yüklenince NavigationCompleted tetiklenir → taze oturum çerezleri cookies.txt'e yazılır → uygulama kapanır.
                if (isSilentCookieRefresh)
                {
                    webView.CoreWebView2.Navigate("https://www.youtube.com");
                    return;
                }

                // Komut satırı argümanı (örn: tam URL, /settings veya /downlist) varsa yönlendir
                string[] args = Environment.GetCommandLineArgs();
                string? initialLoginUrl = null;
                string targetPath = "/downlist";
                string? url = null;

                if (args.Length > 1)
                {
                    string pathArg = args[1].Trim();
                    if (pathArg.Contains("accounts.google.com") || pathArg.Contains("youtube.com"))
                    {
                        // Tepsi menüsünden "YouTube'da Oturum Aç" argümanı ile başlatıldıysa
                        // Ana pencere /downlist olarak kalır, oturum küçük pencerede açılır
                        initialLoginUrl = pathArg;
                    }
                    else if (pathArg.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || pathArg.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                    {
                        url = pathArg;
                    }
                    else if (pathArg.StartsWith("/"))
                    {
                        targetPath = pathArg;
                    }
                }

                if (string.IsNullOrEmpty(url))
                {
                    url = GetAppUrl().TrimEnd('/') + targetPath;
                }

                // Backend sunucusunun çalıştığından emin ol (kapalıysa başlat)
                EnsureBackendRunning();

                // Backend sunucusunun hazır olmasını bekle (race condition ve bağlantı reddi hatalarını engeller)
                await WaitForBackendReadyAsync(GetAppUrl(), 15);

                webView.CoreWebView2.Navigate(url);

                if (!string.IsNullOrEmpty(initialLoginUrl))
                {
                    OpenYouTubeCookieWindow(initialLoginUrl, isBackgroundStartup: false);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("WebView2 arayüzü başlatılamadı: " + ex.Message, "Hata", MessageBoxButton.OK, MessageBoxImage.Error);
            }
        }

        private async System.Threading.Tasks.Task<bool> WaitForBackendReadyAsync(string baseUrl, int maxWaitSeconds = 15)
        {
            try
            {
                using (var client = new System.Net.Http.HttpClient())
                {
                    client.Timeout = TimeSpan.FromMilliseconds(600);
                    string testUrl = baseUrl.TrimEnd('/') + "/api/version";
                    DateTime startTime = DateTime.Now;

                    while ((DateTime.Now - startTime).TotalSeconds < maxWaitSeconds)
                    {
                        try
                        {
                            var response = await client.GetAsync(testUrl);
                            if (response.IsSuccessStatusCode)
                            {
                                return true;
                            }
                        }
                        catch
                        {
                            // Backend henüz dinlemede değil veya açılıyor, bekle ve tekrar dene
                        }
                        await System.Threading.Tasks.Task.Delay(250);
                    }
                }
            }
            catch {}
            return false;
        }

        private string GetAppUrl()
        {
            string port = "4141";
            try
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
                string parentDir = Path.GetDirectoryName(baseDir) ?? baseDir;

                string iniPath = Path.Combine(baseDir, "configwin.ini");
                if (!File.Exists(iniPath))
                {
                    iniPath = Path.Combine(parentDir, "configwin.ini");
                }

                if (File.Exists(iniPath))
                {
                    foreach (var line in File.ReadLines(iniPath))
                    {
                        var trimmed = line.Trim();
                        if (trimmed.StartsWith(";") || trimmed.StartsWith("#")) continue;
                        if (trimmed.ToLower().StartsWith("port"))
                        {
                            var parts = trimmed.Split('=');
                            if (parts.Length > 1 && parts[0].Trim().Equals("port", StringComparison.OrdinalIgnoreCase))
                            {
                                string p = parts[1].Trim();
                                if (!string.IsNullOrEmpty(p)) port = p;
                                break;
                            }
                        }
                    }
                }
            }
            catch {}
            return "http://127.0.0.1:" + port;
        }

        /// <summary>
        /// Backend sunucusunun (Node.js) açık olup olmadığını kontrol eder.
        /// Sunucu portu zaten yanıt veriyorsa hiçbir harici işlem başlatmaz.
        /// Sunucu kapalıysa ve tepsi uygulaması çalışmıyorsa HaYTooL YT Downloader.exe başlatır.
        /// </summary>
        private void EnsureBackendRunning()
        {
            try
            {
                string appUrl = GetAppUrl();
                Uri u = new Uri(appUrl);
                int port = u.Port;

                // Port zaten dinleniyorsa backend ayaktadır
                if (IsPortResponding(port))
                {
                    return;
                }

                // Port henüz kapalıysa sunucuyu dahili TrayManager üzerinden güvenle başlat
                _trayManager?.StartNode();
            }
            catch (Exception ex)
            {
                System.Diagnostics.Debug.WriteLine("Backend baslatilamadi: " + ex.Message);
            }
        }

        private static bool IsPortResponding(int port)
        {
            try
            {
                using (var client = new System.Net.Sockets.TcpClient())
                {
                    var connectTask = client.ConnectAsync("127.0.0.1", port);
                    _ = connectTask.ContinueWith(t => _ = t.Exception, System.Threading.Tasks.TaskContinuationOptions.OnlyOnFaulted);
                    return connectTask.Wait(300) && client.Connected;
                }
            }
            catch
            {
                return false;
            }
        }



        public void PlayVideoNative(string filePath, string title, string channelName, string publishDate, string videoId)
        {
            try
            {
                // Uzak HTTP / HTTPS akışları (m3u8 veya doğrudan video linkleri)
                if (filePath.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || filePath.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                {
                    string sUrl = GetAppUrl();
                    PlayerWindow streamPlayer = new PlayerWindow(filePath, title, channelName, publishDate, videoId, sUrl);
                    streamPlayer.Show();
                    return;
                }

                // Slash işaretlerini Windows uyumlu yap
                string normalizedPath = filePath.Replace('/', Path.DirectorySeparatorChar);

                // Eğer path göreceli (relative) ise, uygulamanın kurulu olduğu kök klasörle birleştir
                if (!Path.IsPathRooted(normalizedPath))
                {
                    string binDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
                    string appRootDir = Path.GetDirectoryName(binDir) ?? binDir;
                    normalizedPath = Path.Combine(appRootDir, normalizedPath);
                }

                if (string.IsNullOrEmpty(normalizedPath) || !File.Exists(normalizedPath))
                {
                    MessageBox.Show("Video dosyası yerel diskte bulunamadı: " + normalizedPath, "Hata", MessageBoxButton.OK, MessageBoxImage.Warning);
                    return;
                }

                // Oynatıcı Penceresini Aç
                string serverUrl = GetAppUrl();
                PlayerWindow player = new PlayerWindow(normalizedPath, title, channelName, publishDate, videoId, serverUrl);
                player.Show();
            }
            catch (Exception ex)
            {
                MessageBox.Show("Video oynatılamadı: " + ex.Message, "Hata", MessageBoxButton.OK, MessageBoxImage.Error);
            }
        }

        protected override void OnSourceInitialized(EventArgs e)
        {
            base.OnSourceInitialized(e);
            WindowHelper.SetWindowAppId(this, "HaYTooL.MainWindow");

            if (!_isHookAdded)
            {
                try
                {
                    HwndSource? source = HwndSource.FromHwnd(new WindowInteropHelper(this).Handle);
                    if (source != null)
                    {
                        source.AddHook(new HwndSourceHook(WndProc));
                        _isHookAdded = true;
                    }
                }
                catch {}
            }
        }

        private readonly WindowHelper.FullScreenState _webFullScreenState = new WindowHelper.FullScreenState();

        private void WebCoreWebView2_ContainsFullScreenElementChanged(object? sender, object e)
        {
            var webView = sender as Microsoft.Web.WebView2.Core.CoreWebView2;
            if (webView == null) return;

            this.Dispatcher.Invoke(() =>
            {
                if (webView.ContainsFullScreenElement)
                {
                    WindowHelper.EnterFullScreen(this, _webFullScreenState);
                }
                else
                {
                    WindowHelper.ExitFullScreen(this, _webFullScreenState);
                }
            });
        }

        // Türkçe Açıklama: Dış link navigasyon isteklerini yakalar, iptal eder ve varsayılan tarayıcıda açar.
        private void CoreWebView2_NavigationStarting(object? sender, Microsoft.Web.WebView2.Core.CoreWebView2NavigationStartingEventArgs e)
        {
            string uri = e.Uri;
            if (string.IsNullOrEmpty(uri)) return;

            // Sadece HTTP/HTTPS bağlantılarını filtrele
            if (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                string appUrl = GetAppUrl();
                try
                {
                    Uri appUri = new Uri(appUrl);
                    Uri targetUri = new Uri(uri);

                    // YouTube ve Google oturum açma / embed sayfaları dahili profilde çerez ve oynatıcı için WebView2 içinde kalmalıdır
                    bool isAuthDomain = targetUri.Host.EndsWith("youtube.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("youtube-nocookie.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("ytimg.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("google.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("gstatic.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("googleusercontent.com", StringComparison.OrdinalIgnoreCase);

                    bool isLocalApp = (targetUri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || targetUri.Host.Equals("127.0.0.1", StringComparison.OrdinalIgnoreCase)) && targetUri.Port == appUri.Port;
                    bool isVirtualDrive = targetUri.Host.StartsWith("haytool-", StringComparison.OrdinalIgnoreCase)
                                       && targetUri.Host.EndsWith(".local", StringComparison.OrdinalIgnoreCase);

                    // Eğer oturum sayfası, sanal yerel disk veya localhost/backend sunucumuz değilse dış tarayıcıya aç
                    if (!isAuthDomain && !isLocalApp && !isVirtualDrive)
                    {
                        // Navigasyonu iptal et
                        e.Cancel = true;

                        // Varsayılan tarayıcıda aç
                        ProcessStartInfo psi = new ProcessStartInfo(uri);
                        psi.UseShellExecute = true;
                        Process.Start(psi);
                    }
                }
                catch (Exception)
                {
                    // URL ayrıştırma veya açma hatası durumunda navigasyonu bozma
                }
            }
        }

        // Türkçe Açıklama: Target="_blank" şeklinde yeni pencerede açılmak istenen dış linkleri engeller ve varsayılan tarayıcıya yönlendirir.
        private void CoreWebView2_NewWindowRequested(object? sender, Microsoft.Web.WebView2.Core.CoreWebView2NewWindowRequestedEventArgs e)
        {
            try
            {
                string uri = e.Uri;
                if (!string.IsNullOrEmpty(uri))
                {
                    Uri targetUri = new Uri(uri);
                    bool isGoogleSearch = targetUri.Host.EndsWith("google.com", StringComparison.OrdinalIgnoreCase)
                                       && targetUri.AbsolutePath.StartsWith("/search", StringComparison.OrdinalIgnoreCase);
                    bool isAuthDomain = !isGoogleSearch && (
                                        targetUri.Host.EndsWith("youtube.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("google.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("gstatic.com", StringComparison.OrdinalIgnoreCase)
                                     || targetUri.Host.EndsWith("googleusercontent.com", StringComparison.OrdinalIgnoreCase));

                    if (!isAuthDomain)
                    {
                        e.Handled = true;
                        ProcessStartInfo psi = new ProcessStartInfo(uri);
                        psi.UseShellExecute = true;
                        Process.Start(psi);
                    }
                }
            }
            catch {}
        }

        // Türkçe Açıklama: WebView2 içindeki YouTube oturum çerezlerini Netscape cookies.txt formatında kök dizine yazar.
        private async System.Threading.Tasks.Task NotifyBackendCookiesUpdatedAsync()
        {
            try
            {
                using (var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(6) })
                {
                    string verifyUrl = GetAppUrl().TrimEnd('/') + "/api/youtube-auth-status?verify=1";
                    await http.GetAsync(verifyUrl);
                }
            }
            catch {}
        }

        public async System.Threading.Tasks.Task SyncYouTubeCookiesToFileAsync(Microsoft.Web.WebView2.Core.CoreWebView2? customCoreWebView = null, bool overwriteExisting = false)
        {
            try
            {
                var targetCore = customCoreWebView ?? webView?.CoreWebView2;
                if (targetCore == null) return;

                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string rootDir = Directory.Exists(Path.Combine(baseDir, "public")) ? baseDir : (Directory.GetParent(baseDir)?.FullName ?? baseDir);
                string rootCookiePath = Path.Combine(rootDir, "cookies.txt");
                string baseCookiePath = Path.Combine(baseDir, "cookies.txt");

                // Ana oynatıcı penceresinden (overwriteExisting == false) çağrıldığında:
                // Eğer diskte zaten geçerli bir cookies.txt varsa asla üzerine yazma (YouTube embed rotasyonunun çerezi bozmasını önler).
                if (!overwriteExisting && (File.Exists(rootCookiePath) || File.Exists(baseCookiePath)))
                {
                    return;
                }

                var cookieManager = targetCore.CookieManager;
                var cookies = await cookieManager.GetCookiesAsync("https://www.youtube.com");
                if (cookies == null || cookies.Count == 0) return;

                bool hasLoginInfo = false;
                System.Text.StringBuilder sb = new System.Text.StringBuilder();
                sb.AppendLine("# Netscape HTTP Cookie File");
                sb.AppendLine("# https://curl.haxx.se/rfc/cookie_spec.html");
                sb.AppendLine("# This file was generated by HaYTooL Player Native Bridge.");
                sb.AppendLine();

                foreach (var c in cookies)
                {
                    string domain = c.Domain;
                    string includeSubdomains = domain.StartsWith(".") ? "TRUE" : "FALSE";
                    string path = string.IsNullOrEmpty(c.Path) ? "/" : c.Path;
                    string secure = c.IsSecure ? "TRUE" : "FALSE";
                    long expires = 2147483647;
                    if (c.Expires > DateTime.MinValue && c.Expires < DateTime.MaxValue)
                    {
                        try
                        {
                            expires = (long)(c.Expires - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds;
                            if (expires <= 0) expires = 2147483647;
                        }
                        catch {}
                    }

                    sb.AppendLine(string.Format("{0}\t{1}\t{2}\t{3}\t{4}\t{5}\t{6}",
                        domain, includeSubdomains, path, secure, expires, c.Name, c.Value));

                    if (c.Name == "LOGIN_INFO" || c.Name == "__Secure-1PSID" || c.Name == "__Secure-3PSID" || c.Name == "SAPISID" || c.Name == "SID" || c.Name == "__Secure-3PAPISID" || c.Name == "__Secure-1PAPISID")
                    {
                        hasLoginInfo = true;
                    }
                }

                if (hasLoginInfo)
                {
                    var utf8NoBom = new System.Text.UTF8Encoding(false);
                    string cookieText = sb.ToString();
                    await System.Threading.Tasks.Task.Run(() =>
                    {
                        try { File.WriteAllText(rootCookiePath, cookieText, utf8NoBom); } catch {}
                        try
                        {
                            if (!string.Equals(Path.GetFullPath(rootCookiePath), Path.GetFullPath(baseCookiePath), StringComparison.OrdinalIgnoreCase))
                            {
                                File.WriteAllText(baseCookiePath, cookieText, utf8NoBom);
                            }
                        }
                        catch {}
                    });
                    _ = NotifyBackendCookiesUpdatedAsync();
                }
            }
            catch {}
        }

        // Türkçe Açıklama: WebView2 içindeki tüm Google ve YouTube çerezlerini siler, oturumu sıfırlar.
        public async Task ClearYouTubeSessionAsync()
        {
            try
            {
                if (webView != null && webView.CoreWebView2 != null)
                {
                    var cookieManager = webView.CoreWebView2.CookieManager;
                    
                    var ytCookies = await cookieManager.GetCookiesAsync("https://www.youtube.com");
                    if (ytCookies != null)
                    {
                        foreach (var c in ytCookies)
                        {
                            cookieManager.DeleteCookie(c);
                        }
                    }

                    var gCookies = await cookieManager.GetCookiesAsync("https://accounts.google.com");
                    if (gCookies != null)
                    {
                        foreach (var c in gCookies)
                        {
                            cookieManager.DeleteCookie(c);
                        }
                    }

                    var googleRootCookies = await cookieManager.GetCookiesAsync("https://google.com");
                    if (googleRootCookies != null)
                    {
                        foreach (var c in googleRootCookies)
                        {
                            cookieManager.DeleteCookie(c);
                        }
                    }
                }

                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string rootDir = Directory.Exists(Path.Combine(baseDir, "public")) ? baseDir : (Directory.GetParent(baseDir)?.FullName ?? baseDir);

                try { if (File.Exists(Path.Combine(rootDir, "cookies.txt"))) File.Delete(Path.Combine(rootDir, "cookies.txt")); } catch {}
                try { if (File.Exists(Path.Combine(baseDir, "cookies.txt"))) File.Delete(Path.Combine(baseDir, "cookies.txt")); } catch {}
                try
                {
                    string authCookiesDb = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "HaYTooLPlayer_Auth", "EBWebView", "Default", "Network", "Cookies");
                    if (File.Exists(authCookiesDb)) File.Delete(authCookiesDb);
                }
                catch {}
                _ = NotifyBackendCookiesUpdatedAsync();
            }
            catch {}
        }

        private static Window? _cookieWindowInstance = null;

        // Türkçe Açıklama: YouTube oturum & çerez penceresini İZOLE profil (HaYTooLPlayer_Auth) altında açar.
        // Resmi yt-dlp rehberine uygun olarak Google girişi tamamlandığında ağır youtube.com ana sayfası yerine
        // statik https://www.youtube.com/robots.txt adresine düşer; böylece YouTube arka plan RotateCookies
        // rotasyonu tetiklenmeden çerezler dondurulmuş (uzun ömürlü) biçimde cookies.txt dosyasına kaydedilir,
        // sunucu anında bilgilendirilerek rozet yeşile çevrilir ve pencere otomatik kapanır.
        public void OpenYouTubeCookieWindow(string? targetUrl = null, bool isBackgroundStartup = false, bool isAutoRecovery = false)
        {
            string defaultLoginUrl = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Frobots.txt";
            string finalUrl = string.IsNullOrEmpty(targetUrl) ? defaultLoginUrl : targetUrl;
            if (finalUrl.Contains("accounts.google.com") && finalUrl.Contains("continue=https%3A%2F%2Fwww.youtube.com") && !finalUrl.Contains("robots.txt"))
            {
                finalUrl = finalUrl.Replace("continue=https%3A%2F%2Fwww.youtube.com", "continue=https%3A%2F%2Fwww.youtube.com%2Frobots.txt");
            }
            else if (finalUrl.Equals("https://www.youtube.com", StringComparison.OrdinalIgnoreCase) || finalUrl.Equals("https://www.youtube.com/", StringComparison.OrdinalIgnoreCase))
            {
                finalUrl = defaultLoginUrl;
            }

            try
            {
                // Eğer pencere zaten açıksa
                if (_cookieWindowInstance != null && _cookieWindowInstance.IsLoaded)
                {
                    if (!isBackgroundStartup && !isAutoRecovery)
                    {
                        _cookieWindowInstance.Width = 620;
                        _cookieWindowInstance.Height = 650;
                        _cookieWindowInstance.Left = (SystemParameters.PrimaryScreenWidth - 620) / 2;
                        _cookieWindowInstance.Top = (SystemParameters.PrimaryScreenHeight - 650) / 2;
                        _cookieWindowInstance.WindowStyle = WindowStyle.SingleBorderWindow;
                        _cookieWindowInstance.ShowInTaskbar = true;
                        _cookieWindowInstance.Opacity = 1;
                        if (_cookieWindowInstance.WindowState == WindowState.Minimized)
                        {
                            _cookieWindowInstance.WindowState = WindowState.Normal;
                        }
                        _cookieWindowInstance.Activate();
                        _cookieWindowInstance.Focus();
                    }
                    return;
                }

                var cookieWin = new Window
                {
                    Title = isAutoRecovery
                        ? "HaYTooL - Otomatik YouTube Oturum Yenileme (Tamamlanınca kapanır)"
                        : "HaYTooL - YouTube Oturum Aç (Giriş tamamlanınca otomatik kapanır)",
                    WindowStartupLocation = isBackgroundStartup ? WindowStartupLocation.Manual : WindowStartupLocation.CenterScreen,
                    Width = isBackgroundStartup ? 1 : 620,
                    Height = isBackgroundStartup ? 1 : 650,
                    Left = isBackgroundStartup ? -32000 : (SystemParameters.PrimaryScreenWidth - 620) / 2,
                    Top = isBackgroundStartup ? -32000 : (SystemParameters.PrimaryScreenHeight - 650) / 2,
                    WindowStyle = isBackgroundStartup ? WindowStyle.None : WindowStyle.SingleBorderWindow,
                    ShowInTaskbar = !isBackgroundStartup,
                    Opacity = isBackgroundStartup ? 0 : 1,
                    ShowActivated = !isBackgroundStartup && !isAutoRecovery,
                    Focusable = !isBackgroundStartup,
                    Background = new System.Windows.Media.SolidColorBrush(System.Windows.Media.Color.FromRgb(24, 24, 27)),
                    Topmost = false
                };
                _cookieWindowInstance = cookieWin;

                var wv = new Microsoft.Web.WebView2.Wpf.WebView2();
                cookieWin.Content = wv;
                bool cookiesExportedAndClosing = false;

                cookieWin.Loaded += async (s, e) =>
                {
                    try
                    {
                        // İzole oturum profili: Ana oynatıcıdaki YouTube embed videoları bu oturumun çerezlerini döndüremez (rotate edemez)!
                        string authProfileDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "HaYTooLPlayer_Auth");
                        bool useCpuRender = ReadIniSetting("playerGpuMode", "gpu").Equals("cpu", StringComparison.OrdinalIgnoreCase);
                        string browserArgs = useCpuRender
                            ? "--autoplay-policy=no-user-gesture-required --disable-gpu --disable-gpu-compositing --disable-accelerated-video-decode"
                            : "--autoplay-policy=no-user-gesture-required";
                        var options = new Microsoft.Web.WebView2.Core.CoreWebView2EnvironmentOptions(browserArgs);
                        var authEnv = await CoreWebView2Environment.CreateAsync(null, authProfileDir, options);
                        await wv.EnsureCoreWebView2Async(authEnv);

                        wv.CoreWebView2.NavigationCompleted += async (navSender, navArgs) =>
                        {
                            try
                            {
                                string currentUri = wv.Source?.ToString() ?? "";
                                // Kullanıcı giriş yapıp youtube.com ana sayfasına yönlendirildiyse hemen statik robots.txt'ye geçir (token rotasyonunu durdur)
                                if (currentUri.StartsWith("https://www.youtube.com", StringComparison.OrdinalIgnoreCase) &&
                                    !currentUri.StartsWith("https://www.youtube.com/robots.txt", StringComparison.OrdinalIgnoreCase) &&
                                    !currentUri.Contains("RotateCookies") &&
                                    !currentUri.Contains("accounts"))
                                {
                                    wv.CoreWebView2.Navigate("https://www.youtube.com/robots.txt");
                                    return;
                                }

                                if (currentUri.StartsWith("https://www.youtube.com/robots.txt", StringComparison.OrdinalIgnoreCase) && !cookiesExportedAndClosing)
                                {
                                    var ytCookies = await wv.CoreWebView2.CookieManager.GetCookiesAsync("https://www.youtube.com");
                                    bool loggedIn = ytCookies != null && ytCookies.Any(c =>
                                        c.Name == "LOGIN_INFO" || c.Name == "__Secure-1PSID" || c.Name == "SID" || c.Name == "SAPISID");

                                    if (loggedIn)
                                    {
                                        cookiesExportedAndClosing = true;
                                        try
                                        {
                                            await wv.CoreWebView2.ExecuteScriptAsync(@"
                                                document.body.style.cssText = 'margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;text-align:center;';
                                                document.body.innerHTML = '<div style=""padding:32px;background:#1e293b;border:1px solid rgba(34,197,94,0.4);border-radius:16px;max-width:420px;box-shadow:0 20px 40px rgba(0,0,0,0.4)""><div style=""font-size:42px;margin-bottom:12px"">✅</div><h2 style=""margin:0 0 8px;color:#4ade80;font-size:18px"">YouTube Oturumu Bağlandı!</h2><p style=""margin:0;color:#94a3b8;font-size:13px;line-height:1.5"">Çerezleriniz uzun ömürlü korumalı modda kaydedildi. Pencere otomatik kapatılıyor...</p></div>';
                                            ");
                                        }
                                        catch {}

                                        await SyncYouTubeCookiesToFileAsync(wv.CoreWebView2, overwriteExisting: true);
                                        if (isAutoRecovery)
                                        {
                                            try
                                            {
                                                string dbgPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
                                                File.AppendAllText(dbgPath, $"[{DateTime.Now}] [AutoCookie] Görünmez yenileme BAŞARILI: çerezler güncellendi, pencere kapatılıyor.\n");
                                            }
                                            catch {}
                                        }
                                        await System.Threading.Tasks.Task.Delay(isBackgroundStartup ? 300 : 1200);
                                        try { if (cookieWin.IsLoaded) cookieWin.Close(); } catch {}
                                    }
                                    else if (!isBackgroundStartup)
                                    {
                                        // Henüz oturum yoksa Google giriş ekranına yönlendir
                                        wv.CoreWebView2.Navigate("https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Frobots.txt");
                                    }
                                }
                            }
                            catch {}
                        };

                        wv.CoreWebView2.Navigate(finalUrl);
                    }
                    catch (Exception ex)
                    {
                        if (!isBackgroundStartup)
                        {
                            MessageBox.Show("YouTube oturum penceresi yüklenemedi: " + ex.Message);
                        }
                    }
                };

                if (isBackgroundStartup)
                {
                    System.Threading.Tasks.Task.Run(async () =>
                    {
                        await System.Threading.Tasks.Task.Delay(15000);
                        await this.Dispatcher.InvokeAsync(async () =>
                        {
                            try
                            {
                                if (cookieWin != null && cookieWin.IsLoaded && cookieWin.Opacity == 0)
                                {
                                    if (isAutoRecovery && !cookiesExportedAndClosing)
                                    {
                                        try
                                        {
                                            string dbgPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wv2_debug.log");
                                            File.AppendAllText(dbgPath, $"[{DateTime.Now}] [AutoCookie] Görünmez yenileme 15 sn içinde oturuma ulaşamadı (manuel giriş gerekli); pencere sessizce kapatılıyor.\n");
                                        }
                                        catch {}
                                        try
                                        {
                                            using (var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(5) })
                                            {
                                                await http.GetAsync(GetAppUrl().TrimEnd('/') + "/api/youtube-auth-status?verify=1&auto_failed=1");
                                            }
                                        }
                                        catch {}
                                    }
                                    cookieWin.Close();
                                }
                            }
                            catch {}
                        });
                    });
                }

                // Pencere kapandığında henüz aktarılmadıysa çerezleri kaydet ve WebView2 kontrolünü bellekten düşür
                cookieWin.Closed += async (s, e) =>
                {
                    _cookieWindowInstance = null;
                    try
                    {
                        if (!cookiesExportedAndClosing && wv?.CoreWebView2 != null)
                        {
                            await SyncYouTubeCookiesToFileAsync(wv.CoreWebView2, overwriteExisting: true);
                        }
                    }
                    catch {}
                    try
                    {
                        wv?.Dispose();
                    }
                    catch {}
                };

                cookieWin.Show();
            }
            catch {}
        }
    }
}