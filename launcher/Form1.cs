using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AllmapLauncher;

public partial class Form1 : Form
{
    private static readonly Color Bg = ColorTranslator.FromHtml("#0b1622");
    private static readonly Color Panel = ColorTranslator.FromHtml("#16222f");
    private static readonly Color Border = ColorTranslator.FromHtml("#3a5a78");
    private static readonly Color TextColor = ColorTranslator.FromHtml("#cde0e8");
    private static readonly Color Dim = ColorTranslator.FromHtml("#8fa8bd");
    private static readonly Color Accent = ColorTranslator.FromHtml("#66ccff");
    private static readonly Color Green = ColorTranslator.FromHtml("#2e7d46");
    private static readonly Color Red = ColorTranslator.FromHtml("#9c3a3a");

    private Process? _serverProcess;
    private TextBox _portInput = new();
    private Button _startBtn = new();
    private Button _stopBtn = new();
    private Label _statusLabel = new();
    private LinkLabel _openLink = new();
    private Label _modulesLabel = new();
    private Panel _modulesListPanel = new();
    private CheckBox _offlineCheck = new();
    private Button _updateBtn = new();
    private bool _stoppingIntentionally;
    private readonly HttpClient _http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };

    public Form1()
    {
        InitializeComponent();
        BuildUi();
        RefreshStatus();
        RenderModulesList();
        _ = CheckForRunningServerAsync();
        _ = CheckForUpdateQuietAsync();
    }

    // The launcher has no memory of a server it didn't itself start (e.g. it
    // was closed and reopened while the server kept running). On open, check
    // whether something is already listening on the configured port and, if
    // so, reattach to its actual OS process (via netstat -> PID) so Stop and
    // crash-restart still work, instead of assuming the server is stopped.
    private async Task CheckForRunningServerAsync()
    {
        var port = _portInput.Text;
        try
        {
            await _http.GetStringAsync($"http://localhost:{port}/api/settings");
        }
        catch
        {
            return; // nothing listening - genuinely stopped
        }

        var pid = FindListeningPid(port);
        if (pid.HasValue)
        {
            try
            {
                _serverProcess = Process.GetProcessById(pid.Value);
                _serverProcess.EnableRaisingEvents = true;
                _serverProcess.Exited += ServerProcess_Exited;
            }
            catch
            {
                _serverProcess = null;
            }
        }

        RefreshStatus();
        RenderModulesList();
    }

    private int? FindListeningPid(string port)
    {
        try
        {
            var psi = new ProcessStartInfo("netstat", "-ano") { RedirectStandardOutput = true, UseShellExecute = false, CreateNoWindow = true };
            using var proc = Process.Start(psi);
            if (proc == null) return null;
            string output = proc.StandardOutput.ReadToEnd();
            proc.WaitForExit(2000);
            foreach (var line in output.Split('\n'))
            {
                if (!line.Contains("LISTENING")) continue;
                if (!line.Contains(":" + port + " ") && !line.TrimEnd().EndsWith(":" + port)) continue;
                var parts = line.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length > 0 && int.TryParse(parts[parts.Length - 1], out int pid)) return pid;
            }
        }
        catch { }
        return null;
    }

    private Button MakeButton(string text, int width = 0)
    {
        var b = new Button
        {
            Text = text,
            BackColor = Panel,
            ForeColor = Accent,
            FlatStyle = FlatStyle.Flat,
            Font = new Font("Segoe UI", 9),
            Height = 28,
            Width = width > 0 ? width : 100,
            Cursor = Cursors.Hand
        };
        b.FlatAppearance.BorderColor = Border;
        b.FlatAppearance.BorderSize = 1;
        return b;
    }

    private Panel MakeCard(string title, int x, int y, int width, int height)
    {
        var card = new Panel
        {
            Location = new Point(x, y),
            Size = new Size(width, height),
            BackColor = Panel
        };
        card.Paint += (s, e) =>
        {
            using var pen = new Pen(Border);
            e.Graphics.DrawRectangle(pen, 0, 0, card.Width - 1, card.Height - 1);
            using var accentPen = new Pen(Accent);
            e.Graphics.DrawLine(accentPen, 1, 30, card.Width - 2, 30);
        };

        var header = new Label
        {
            Text = title.ToUpperInvariant(),
            ForeColor = Accent,
            Font = new Font("Segoe UI Semibold", 9),
            Location = new Point(12, 7),
            AutoSize = true
        };
        card.Controls.Add(header);
        return card;
    }

    private void BuildUi()
    {
        BackColor = Bg;
        ForeColor = TextColor;
        ClientSize = new Size(400, 672);

        var title = new Label
        {
            Text = "Ke5ucy's Allmap",
            ForeColor = TextColor,
            Font = new Font("Segoe UI Semibold", 14),
            AutoSize = true,
            Location = new Point(20, 16)
        };

        // ----- Server card -----
        var serverCard = MakeCard("Server", 20, 56, 360, 200);

        var portLabel = new Label { Text = "Port", ForeColor = Dim, AutoSize = true, Location = new Point(12, 44) };
        _portInput.Text = "3100";
        _portInput.BackColor = Bg;
        _portInput.ForeColor = TextColor;
        _portInput.BorderStyle = BorderStyle.FixedSingle;
        _portInput.Width = 70;
        _portInput.Location = new Point(12, 64);

        _startBtn = MakeButton("Start", 100);
        _startBtn.Location = new Point(12, 100);
        _startBtn.Click += (s, e) => StartServer();

        _stopBtn = MakeButton("Stop", 100);
        _stopBtn.Location = new Point(120, 100);
        _stopBtn.Click += (s, e) => StopServer();

        _statusLabel = new Label { ForeColor = Dim, AutoSize = true, Location = new Point(12, 140), Font = new Font("Segoe UI", 9) };
        _openLink = new LinkLabel
        {
            LinkColor = Accent,
            ActiveLinkColor = Accent,
            AutoSize = true,
            Location = new Point(12, 158),
            Visible = false,
            Text = "Open the map"
        };
        _openLink.Click += (s, e) =>
        {
            Process.Start(new ProcessStartInfo("http://localhost:" + _portInput.Text) { UseShellExecute = true });
        };

        _offlineCheck = new CheckBox
        {
            Text = "Start in offline mode",
            ForeColor = TextColor,
            Font = new Font("Segoe UI", 9),
            AutoSize = true,
            Location = new Point(12, 180)
        };

        serverCard.Controls.AddRange(new Control[] { portLabel, _portInput, _startBtn, _stopBtn, _statusLabel, _openLink, _offlineCheck });

        // ----- Modules card -----
        var modulesCard = MakeCard("Modules", 20, 266, 360, 140);

        _modulesLabel = new Label { Text = "No modules loaded.", ForeColor = Dim, AutoSize = true, Location = new Point(12, 44), Font = new Font("Segoe UI", 9) };

        _modulesListPanel = new Panel { Location = new Point(12, 44), Size = new Size(336, 86), AutoScroll = true };

        modulesCard.Controls.AddRange(new Control[] { _modulesLabel, _modulesListPanel });

        // ----- Data card -----
        // Module folder buttons come from each module's own manifest.json
        // ("launcherFolders": [{ "label", "path" }], path relative to that
        // module's folder) - the launcher knows nothing about any module.
        var moduleFolders = ScanModuleFolders();
        int folderRows = (moduleFolders.Count + 1) / 2;
        int dataCardHeight = 160 + folderRows * 32;
        var dataCard = MakeCard("Data", 20, 416, 360, dataCardHeight);

        var openMapDataBtn = MakeButton("Open map data folder", 170);
        openMapDataBtn.Location = new Point(12, 44);
        openMapDataBtn.Click += (s, e) => OpenFolder(Path.Combine(FindAppRoot(), "public"));

        var openConfigBtn = MakeButton("Open config folder", 170);
        openConfigBtn.Location = new Point(188, 44);
        openConfigBtn.Click += (s, e) => OpenFolder(Path.Combine(FindAppRoot(), "config"));

        var exportSettingsBtn = MakeButton("Export settings", 170);
        exportSettingsBtn.Location = new Point(12, 76);
        exportSettingsBtn.Click += (s, e) => ExportSettings();

        var importSettingsBtn = MakeButton("Import settings", 170);
        importSettingsBtn.Location = new Point(188, 76);
        importSettingsBtn.Click += (s, e) => ImportSettings();

        var exportMapDataBtn = MakeButton("Export map data", 170);
        exportMapDataBtn.Location = new Point(12, 108);
        exportMapDataBtn.Click += (s, e) => ExportMapData();

        var importMapDataBtn = MakeButton("Import map data", 170);
        importMapDataBtn.Location = new Point(188, 108);
        importMapDataBtn.Click += (s, e) => ImportMapData();

        dataCard.Controls.AddRange(new Control[]
        {
            openMapDataBtn, openConfigBtn, exportSettingsBtn, importSettingsBtn, exportMapDataBtn, importMapDataBtn
        });

        for (int i = 0; i < moduleFolders.Count; i++)
        {
            var folder = moduleFolders[i];
            var btn = MakeButton(folder.Label, 170);
            btn.Location = new Point(i % 2 == 0 ? 12 : 188, 140 + (i / 2) * 32);
            btn.Click += (s, e) => OpenFolder(folder.FullPath);
            dataCard.Controls.Add(btn);
        }

        // ----- Footer -----
        int footerY = 416 + dataCardHeight + 8;
        ClientSize = new Size(400, footerY + 56);

        _updateBtn = MakeButton("Check for update", 140);
        var updateBtn = _updateBtn;
        updateBtn.Location = new Point(20, footerY);
        updateBtn.Click += (s, e) => CheckForUpdate();

        var manualBtn = MakeButton("Manual", 90);
        manualBtn.Location = new Point(170, footerY);
        manualBtn.Click += (s, e) => OpenManual();

        var closeBtn = MakeButton("Close", 90);
        closeBtn.Location = new Point(290, footerY);
        closeBtn.Click += (s, e) => Close();

        Controls.AddRange(new Control[] { title, serverCard, modulesCard, dataCard, updateBtn, manualBtn, closeBtn });
    }

    private void StartServer()
    {
        if (_serverProcess != null && !_serverProcess.HasExited) return;

        // The installer puts a private Node.js at <app>\node\node.exe; a
        // developer copy without one falls back to whatever "node" is on PATH.
        var bundledNode = Path.Combine(FindAppRoot(), "node", "node.exe");
        var psi = new ProcessStartInfo
        {
            FileName = File.Exists(bundledNode) ? bundledNode : "node",
            Arguments = $"webserver.js {_portInput.Text}",
            WorkingDirectory = FindAppRoot(),
            UseShellExecute = false,
            CreateNoWindow = true
        };
        psi.Environment["ALLMAP_OFFLINE"] = _offlineCheck.Checked ? "1" : "0";

        try
        {
            _serverProcess = Process.Start(psi);
            _stoppingIntentionally = false;
            if (_serverProcess != null)
            {
                _serverProcess.EnableRaisingEvents = true;
                _serverProcess.Exited += ServerProcess_Exited;
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "Failed to start server: " + ex.Message, "Ke5ucy's Allmap");
            return;
        }

        RefreshStatus();
        RenderModulesList();
    }

    // Module selection is launch configuration, not a live control: the
    // Modules card is always checkboxes, scanned from modules/ and
    // config/settings.json directly - never from a live API call. It's
    // locked (disabled, read-only) whenever the server is running, since you
    // can't change what a running server already loaded into Express without
    // restarting it (see moduleloader.js's wasEnabledAtBoot).
    //
    // Scans modules/ directly (same shape moduleloader.js reads) - no server
    // needed, so modules can be selected before ever clicking Start.
    // A folder under modules/ is a module, period - no manifest.json or
    // install step required for it to show up here. If it has a manifest.json
    // with an id/name, use those (for a nicer display name and to match what
    // moduleloader.js will actually load it as); otherwise fall back to the
    // folder name for both, since we assume whatever's in the folder is a
    // working module even if it isn't wired up yet.
    private List<(string Id, string Name)> ScanModulesOffline()
    {
        var result = new List<(string, string)>();
        var modulesDir = Path.Combine(FindAppRoot(), "modules");
        if (!Directory.Exists(modulesDir)) return result;
        foreach (var dir in Directory.GetDirectories(modulesDir))
        {
            var folderName = Path.GetFileName(dir);
            var id = folderName;
            var name = folderName;
            var manifestPath = Path.Combine(dir, "manifest.json");
            if (File.Exists(manifestPath))
            {
                try
                {
                    var node = JsonNode.Parse(File.ReadAllText(manifestPath));
                    var manifestId = node?["id"]?.GetValue<string>();
                    var manifestName = node?["name"]?.GetValue<string>();
                    if (!string.IsNullOrEmpty(manifestId)) id = manifestId;
                    if (!string.IsNullOrEmpty(manifestName)) name = manifestName;
                }
                catch { /* malformed manifest - still list the folder as a module */ }
            }
            result.Add((id, name));
        }
        return result;
    }

    // Folder buttons a module asks for in its manifest.json:
    // "launcherFolders": [{ "label": "...", "path": "sub/folder" }]. Paths
    // must stay inside that module's own folder.
    private List<(string Label, string FullPath)> ScanModuleFolders()
    {
        var result = new List<(string, string)>();
        var modulesDir = Path.Combine(FindAppRoot(), "modules");
        if (!Directory.Exists(modulesDir)) return result;
        foreach (var dir in Directory.GetDirectories(modulesDir))
        {
            var manifestPath = Path.Combine(dir, "manifest.json");
            if (!File.Exists(manifestPath)) continue;
            try
            {
                var folders = JsonNode.Parse(File.ReadAllText(manifestPath))?["launcherFolders"] as JsonArray;
                if (folders == null) continue;
                var moduleRoot = Path.GetFullPath(dir) + Path.DirectorySeparatorChar;
                foreach (var f in folders)
                {
                    var label = f?["label"]?.GetValue<string>();
                    var rel = f?["path"]?.GetValue<string>();
                    if (string.IsNullOrEmpty(label) || string.IsNullOrEmpty(rel)) continue;
                    var full = Path.GetFullPath(Path.Combine(dir, rel));
                    if (!full.StartsWith(moduleRoot, StringComparison.OrdinalIgnoreCase)) continue;
                    result.Add((label, full));
                }
            }
            catch { /* malformed manifest - no folder buttons from it */ }
        }
        return result;
    }

    private JsonObject LoadSettingsNode()
    {
        var settingsPath = Path.Combine(FindAppRoot(), "config", "settings.json");
        if (!File.Exists(settingsPath)) return new JsonObject();
        try
        {
            return JsonNode.Parse(File.ReadAllText(settingsPath)) as JsonObject ?? new JsonObject();
        }
        catch
        {
            return new JsonObject();
        }
    }

    private void SetModuleEnabledOffline(string id, bool enabled)
    {
        var configDir = Path.Combine(FindAppRoot(), "config");
        Directory.CreateDirectory(configDir);
        var settings = LoadSettingsNode();
        if (settings["moduleEnabled"] is not JsonObject moduleEnabled)
        {
            moduleEnabled = new JsonObject();
            settings["moduleEnabled"] = moduleEnabled;
        }
        moduleEnabled[id] = enabled;
        File.WriteAllText(Path.Combine(configDir, "settings.json"), settings.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
    }

    private void RenderModulesList()
    {
        if (IsDisposed) return;
        _modulesListPanel.Controls.Clear();

        var modules = ScanModulesOffline();
        if (modules.Count == 0)
        {
            _modulesLabel.Text = "No modules loaded.";
            _modulesLabel.Visible = true;
            _modulesListPanel.Visible = false;
            return;
        }

        bool running = _serverProcess != null && !_serverProcess.HasExited;
        var settings = LoadSettingsNode();
        var moduleEnabled = settings["moduleEnabled"] as JsonObject;

        _modulesLabel.Visible = false;
        _modulesListPanel.Visible = true;

        int y = 0;
        foreach (var (id, name) in modules)
        {
            bool enabled = moduleEnabled == null || moduleEnabled[id] == null || (moduleEnabled[id]!.GetValue<bool>());
            var check = new CheckBox
            {
                Text = name + (running ? (enabled ? " (loaded)" : " (not loaded)") : ""),
                Checked = enabled,
                // Left Enabled = true always: a disabled WinForms CheckBox
                // ignores ForeColor entirely and renders with the OS's system
                // disabled-text color (black on this dark theme), regardless
                // of FlatStyle. Locking is enforced in code below instead, so
                // the dimmed color actually shows while the server is running.
                Enabled = true,
                ForeColor = running ? Dim : TextColor,
                Font = new Font("Segoe UI", 9),
                AutoSize = true,
                Location = new Point(0, y)
            };
            var moduleId = id;
            bool lockedAtRender = running;
            bool revertingLock = false;
            check.CheckedChanged += (s, e) =>
            {
                if (lockedAtRender)
                {
                    if (revertingLock) return;
                    revertingLock = true;
                    check.Checked = enabled;
                    revertingLock = false;
                    return;
                }
                SetModuleEnabledOffline(moduleId, check.Checked);
            };
            _modulesListPanel.Controls.Add(check);
            y += 24;
        }
    }

    // If the server process exits on its own (crash), and it wasn't us calling
    // Stop, restart it once automatically rather than silently going dark.
    private void ServerProcess_Exited(object? sender, EventArgs e)
    {
        if (_stoppingIntentionally) return;
        BeginInvoke(() =>
        {
            _statusLabel.Text = "Crashed - restarting...";
            _serverProcess = null;
            StartServer();
        });
    }

    private void StopServer()
    {
        _stoppingIntentionally = true;
        if (_serverProcess != null && !_serverProcess.HasExited)
        {
            _serverProcess.Kill(true);
        }
        _serverProcess = null;
        RefreshStatus();
        RenderModulesList();
    }

    // ----- Updates -----
    // Releases live on GitHub. Each release is tagged with the version
    // (e.g. v0.2.0) and carries "Ke5ucy's Allmap Setup.exe" (online) and
    // "Ke5ucy's Allmap Setup Full.exe". The launcher compares the latest
    // release tag to VERSION.txt, and to update it downloads the small setup
    // and runs it with /UPDATE, which keeps every setting, log and map file.
    // GitHub "owner/repo" the releases come from.
    private const string UpdateRepo = "eapplonie/Ke5ucys-Allmap";

    private string InstalledVersion()
    {
        var versionPath = Path.Combine(FindAppRoot(), "VERSION.txt");
        return File.Exists(versionPath) ? File.ReadAllText(versionPath).Trim() : "0.0.0";
    }

    private static Version ParseVersion(string s)
    {
        s = s.Trim().TrimStart('v', 'V');
        var core = new string(s.TakeWhile(c => char.IsDigit(c) || c == '.').ToArray());
        return Version.TryParse(core.Contains('.') ? core : core + ".0", out var v) ? v : new Version(0, 0);
    }

    private record ReleaseInfo(string Tag, string PageUrl, string? SetupUrl, string? SetupName);

    private async Task<ReleaseInfo?> FetchLatestReleaseAsync()
    {
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(15) };
        http.DefaultRequestHeaders.UserAgent.ParseAdd("Ke5ucys-Allmap-Launcher");
        http.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
        var json = JsonNode.Parse(await http.GetStringAsync($"https://api.github.com/repos/{UpdateRepo}/releases/latest"));
        if (json == null) return null;
        var tag = json["tag_name"]?.GetValue<string>() ?? "";
        var page = json["html_url"]?.GetValue<string>() ?? $"https://github.com/{UpdateRepo}/releases";
        string? url = null, name = null;
        if (json["assets"] is JsonArray assets)
        {
            foreach (var a in assets)
            {
                var n = a?["name"]?.GetValue<string>() ?? "";
                // The online setup: "...Setup.exe" (GitHub turns spaces/apostrophes into dots), not the Full one
                if (n.EndsWith("Setup.exe", StringComparison.OrdinalIgnoreCase) && !n.Contains("Full", StringComparison.OrdinalIgnoreCase))
                {
                    url = a?["browser_download_url"]?.GetValue<string>();
                    name = n;
                }
            }
        }
        return new ReleaseInfo(tag, page, url, name);
    }

    // Quiet check when the launcher opens: only shows anything if a newer
    // release exists (no internet / no repo yet = nothing happens).
    private async Task CheckForUpdateQuietAsync()
    {
        if (string.IsNullOrEmpty(UpdateRepo)) return;
        try
        {
            var rel = await FetchLatestReleaseAsync();
            if (rel == null || ParseVersion(rel.Tag) <= ParseVersion(InstalledVersion())) return;
            _updateBtn.Text = $"Update to {rel.Tag}";
            _updateBtn.BackColor = Green;
            _updateBtn.ForeColor = TextColor;
        }
        catch { }
    }

    private async void CheckForUpdate()
    {
        var version = InstalledVersion();
        if (string.IsNullOrEmpty(UpdateRepo))
        {
            MessageBox.Show(this, $"Ke5ucy's Allmap v{version}.\n\nNo GitHub repository is set yet, so there is nothing to check.", "Ke5ucy's Allmap");
            return;
        }
        ReleaseInfo? rel;
        _updateBtn.Enabled = false;
        var oldText = _updateBtn.Text;
        _updateBtn.Text = "Checking...";
        try { rel = await FetchLatestReleaseAsync(); }
        catch (Exception ex)
        {
            MessageBox.Show(this, "Couldn't reach GitHub: " + ex.Message, "Ke5ucy's Allmap");
            return;
        }
        finally { _updateBtn.Enabled = true; _updateBtn.Text = oldText; }

        if (rel == null || ParseVersion(rel.Tag) <= ParseVersion(version))
        {
            MessageBox.Show(this, $"You have the latest version (v{version}).", "Ke5ucy's Allmap");
            return;
        }
        if (rel.SetupUrl == null)
        {
            if (MessageBox.Show(this, $"Version {rel.Tag} is out (you have v{version}), but its setup file isn't on the release.\n\nOpen the release page?", "Ke5ucy's Allmap", MessageBoxButtons.YesNo) == DialogResult.Yes)
                Process.Start(new ProcessStartInfo(rel.PageUrl) { UseShellExecute = true });
            return;
        }
        if (MessageBox.Show(this, $"Version {rel.Tag} is out (you have v{version}).\n\nDownload and install it now? The server stops, the launcher closes, and setup keeps all your settings, logs, heard stations and map data.", "Ke5ucy's Allmap", MessageBoxButtons.YesNo) != DialogResult.Yes)
            return;

        var dest = Path.Combine(Path.GetTempPath(), "Ke5ucys-Allmap-Setup-" + rel.Tag + ".exe");
        _updateBtn.Enabled = false;
        _updateBtn.Text = "Downloading...";
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
            http.DefaultRequestHeaders.UserAgent.ParseAdd("Ke5ucys-Allmap-Launcher");
            using (var src = await http.GetStreamAsync(rel.SetupUrl))
            using (var fs = File.Create(dest))
                await src.CopyToAsync(fs);
        }
        catch (Exception ex)
        {
            _updateBtn.Enabled = true;
            _updateBtn.Text = oldText;
            MessageBox.Show(this, "Download failed: " + ex.Message, "Ke5ucy's Allmap");
            return;
        }

        StopServer();
        Process.Start(new ProcessStartInfo(dest, "/UPDATE") { UseShellExecute = true });
        Close();
    }

    private void OpenManual()
    {
        var manualPath = Path.Combine(FindAppRoot(), "public", "manual.html");
        if (!File.Exists(manualPath))
        {
            MessageBox.Show(this, "manual.html not found.", "Ke5ucy's Allmap");
            return;
        }
        Process.Start(new ProcessStartInfo(manualPath) { UseShellExecute = true });
    }

    private void ExportSettings()
    {
        var settingsPath = Path.Combine(FindAppRoot(), "config", "settings.json");
        if (!File.Exists(settingsPath))
        {
            MessageBox.Show(this, "No settings file yet - start the server at least once first.", "Ke5ucy's Allmap");
            return;
        }
        using var dlg = new SaveFileDialog { FileName = "allmap-settings.json", Filter = "JSON files|*.json" };
        if (dlg.ShowDialog(this) == DialogResult.OK)
        {
            File.Copy(settingsPath, dlg.FileName, true);
        }
    }

    private void ImportSettings()
    {
        using var dlg = new OpenFileDialog { Filter = "JSON files|*.json" };
        if (dlg.ShowDialog(this) != DialogResult.OK) return;
        try
        {
            System.Text.Json.JsonDocument.Parse(File.ReadAllText(dlg.FileName));
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "That file isn't valid JSON: " + ex.Message, "Ke5ucy's Allmap");
            return;
        }
        var configDir = Path.Combine(FindAppRoot(), "config");
        Directory.CreateDirectory(configDir);
        File.Copy(dlg.FileName, Path.Combine(configDir, "settings.json"), true);
        MessageBox.Show(this, "Settings imported. Restart the server for the map page to pick them up.", "Ke5ucy's Allmap");
    }

    private void ExportMapData()
    {
        using var dlg = new SaveFileDialog { FileName = "allmap-map-data.zip", Filter = "Zip files|*.zip" };
        if (dlg.ShowDialog(this) != DialogResult.OK) return;
        if (File.Exists(dlg.FileName)) File.Delete(dlg.FileName);
        ZipFile.CreateFromDirectory(Path.Combine(FindAppRoot(), "public"), dlg.FileName);
        MessageBox.Show(this, "Map data exported.", "Ke5ucy's Allmap");
    }

    private void ImportMapData()
    {
        using var dlg = new OpenFileDialog { Filter = "Zip files|*.zip" };
        if (dlg.ShowDialog(this) != DialogResult.OK) return;
        var publicDir = Path.Combine(FindAppRoot(), "public");
        try
        {
            ZipFile.ExtractToDirectory(dlg.FileName, publicDir, true);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "Import failed: " + ex.Message, "Ke5ucy's Allmap");
            return;
        }
        MessageBox.Show(this, "Map data imported. Restart the server to pick it up.", "Ke5ucy's Allmap");
    }

    private void OpenFolder(string folderPath)
    {
        Directory.CreateDirectory(folderPath);
        Process.Start(new ProcessStartInfo("explorer.exe", $"\"{folderPath}\"") { UseShellExecute = true });
    }

    private string FindAppRoot()
    {
        var dir = AppDomain.CurrentDomain.BaseDirectory;
        var probe = dir;
        for (int i = 0; i < 6; i++)
        {
            if (File.Exists(Path.Combine(probe, "webserver.js"))) return probe;
            probe = Path.GetFullPath(Path.Combine(probe, ".."));
        }
        return dir;
    }

    private void RefreshStatus()
    {
        bool running = _serverProcess != null && !_serverProcess.HasExited;
        _statusLabel.Text = running ? $"Running on port {_portInput.Text}" : "Stopped";
        _openLink.Visible = running;

        _startBtn.BackColor = running ? Panel : Green;
        _startBtn.ForeColor = running ? Dim : TextColor;
        _stopBtn.BackColor = running ? Red : Panel;
        _stopBtn.ForeColor = running ? TextColor : Dim;

        _portInput.Enabled = !running;
    }
}
