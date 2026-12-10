// winhelper: hide/show Android emulator windows without PowerShell Add-Type.
// usage: winhelper.exe hide   -> hide qemu console + emulator GUI
//        winhelper.exe show   -> show emulator GUI only (console stays hidden)
//        winhelper.exe launch <exe> <args...>
//          start <exe> with a console that is hidden FROM BIRTH
//          (CREATE_NEW_CONSOLE + STARTF_USESHOWWINDOW/SW_HIDE). qemu's helper
//          processes (netsimd, crashpad_handler) inherit that hidden console,
//          so no visible console window is ever created by the whole family.
//        winhelper.exe watchdog <heartbeatFile> <pluginDir>
//          stay-resident guard: if the heartbeat file goes stale (plugin/DSH
//          died or was toggled off), kill every process whose exe lives under
//          pluginDir (emulator, qemu, adb, java/gradle...), then exit.
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;

class WinHelper {
  delegate bool EnumProc(IntPtr h, IntPtr lp);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int c);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inh,
    uint flags, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string reserved; public string desktop; public string title;
    public int x, y, cx, cy, xCountChars, yCountChars, fillAttr, flags;
    public ushort showWindow, cbReserved2; public IntPtr lpReserved2;
    public IntPtr stdin, stdout, stderr;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr proc, thread; public int pid, tid; }

  static int Launch(string[] args) {
    if (args.Length < 2) { Console.WriteLine("launch:missing-args"); return 2; }
    var si = new STARTUPINFO();
    si.cb = System.Runtime.InteropServices.Marshal.SizeOf(si);
    si.flags = 0x00000001;          // STARTF_USESHOWWINDOW
    si.showWindow = 0;              // SW_HIDE
    const uint CREATE_NEW_CONSOLE = 0x00000010;
    var exe = args[1];
    var cmdline = "\"" + exe + "\"";
    for (int i = 2; i < args.Length; i++) cmdline += " \"" + args[i] + "\"";
    PROCESS_INFORMATION pi;
    if (!CreateProcess(exe, cmdline, IntPtr.Zero, IntPtr.Zero, false,
        CREATE_NEW_CONSOLE, IntPtr.Zero, null, ref si, out pi)) {
      Console.WriteLine("launch:error:" + Marshal.GetLastWin32Error());
      return 1;
    }
    CloseHandle(pi.proc); CloseHandle(pi.thread);
    Console.WriteLine("launch:" + pi.pid);
    return 0;
  }
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  // ---- pickfolder: native folder picker (STA thread required by WinForms) ----
  static int PickFolder() {
    string dir = null;
    var t = new System.Threading.Thread(() => {
      using (var d = new System.Windows.Forms.FolderBrowserDialog()) {
        d.Description = "选择要把文件复制到哪个文件夹";
        d.ShowNewFolderButton = true;
        if (d.ShowDialog() == System.Windows.Forms.DialogResult.OK) dir = d.SelectedPath;
      }
    });
    t.SetApartmentState(System.Threading.ApartmentState.STA);
    t.Start(); t.Join();
    Console.WriteLine(dir == null ? "pick:cancel" : "pick:" + dir);
    return dir == null ? 1 : 0;
  }

  // ---- watchdog: plugin died -> kill its whole process family, then suicide ----
  static int Watchdog(string[] args) {
    if (args.Length < 3) { Console.WriteLine("watchdog:missing-args"); return 2; }
    var heartbeat = args[1];
    var pluginDir = args[2].TrimEnd('\\');
    // only one watchdog at a time
    bool createdNew;
    using (var mutex = new System.Threading.Mutex(true, "AndroidCraftWatchdog", out createdNew)) {
      if (!createdNew) return 0;
      while (true) {
        System.Threading.Thread.Sleep(3000);
        bool fresh = false;
        try {
          var age = DateTime.UtcNow - File.GetLastWriteTimeUtc(heartbeat);
          fresh = age.TotalSeconds < 20;
        } catch { fresh = false; }
        if (fresh) continue; // plugin alive -> keep watching
        // heartbeat stale: plugin/DSH is gone -> kill the whole family
        KillFamily(pluginDir);
        System.Threading.Thread.Sleep(1000);
        KillFamily(pluginDir); // second pass: children that outlived parents
        return 0;
      }
    }
  }

  static void KillFamily(string pluginDir) {
    var self = System.Diagnostics.Process.GetCurrentProcess().Id;
    foreach (var p in System.Diagnostics.Process.GetProcesses()) {
      if (p.Id == self) continue;
      string path = null;
      try { path = p.MainModule == null ? null : p.MainModule.FileName; } catch { }
      if (string.IsNullOrEmpty(path)) continue;
      if (!path.StartsWith(pluginDir, StringComparison.OrdinalIgnoreCase)) continue;
      try {
        Console.WriteLine("watchdog:kill:" + p.Id + ":" + path);
        // /T kills the whole tree (qemu children, gradle daemons, adb...)
        var psi = new System.Diagnostics.ProcessStartInfo("taskkill", "/PID " + p.Id + " /T /F");
        psi.CreateNoWindow = true; psi.UseShellExecute = false;
        System.Diagnostics.Process.Start(psi);
      } catch { }
    }
  }

  static int Main(string[] args) {
    if (args.Length > 0 && args[0] == "launch") return Launch(args);
    if (args.Length > 0 && args[0] == "watchdog") return Watchdog(args);
    if (args.Length > 0 && args[0] == "pickfolder") return PickFolder();
    bool show = args.Length > 0 && args[0] == "show";
    int mode = show ? 9 : 0; // SW_RESTORE / SW_HIDE
    var hits = new List<IntPtr>();
    EnumWindows((h, lp) => {
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      string title = t.ToString(), cls = c.ToString();
      bool cand = cls == "ConsoleWindowClass" || cls == "PseudoConsoleWindow"
        || cls == "CASCADIA_HOSTING_WINDOW_CLASS" || cls.StartsWith("Qt");
      if (!cand) return true;
      bool qemu = title.IndexOf("qemu", StringComparison.OrdinalIgnoreCase) >= 0;
      bool gui = title.IndexOf("Android Emulator", StringComparison.OrdinalIgnoreCase) >= 0;
      if (show && gui) hits.Add(h);
      if (!show && (qemu || gui)) hits.Add(h);
      return true;
    }, IntPtr.Zero);
    foreach (var h in hits) ShowWindowAsync(h, mode);
    Console.WriteLine((show ? "show:" : "hide:") + hits.Count);
    return 0;
  }
}
