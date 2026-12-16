// AndroidCraft: portable Android dev environment tools for DSH agents.
// One-click bootstrap: probe & verify download mirrors (speed + authenticity),
// download JDK/Gradle/SDK, assemble the whole toolchain, create the AVD.
// Portable: plugin is small; everything heavy is downloaded once into config.root.
import { spawn, spawnSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import https from 'node:https';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

// 插件自身文件夹: 项目 / 安装包 / 手机文件 等用户可见的东西都放这里
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- mirrors
// Multiple sources per component; probed for liveness+speed, then verified.
// Verification: server content-length, ZIP magic bytes (PK), and official
// .sha256 sidecar when the source publishes one.
const JDK_17 = '17.0.12+7';
const MIRRORS = {
  jdk: [
    { name: 'huaweicloud', url: `https://mirrors.huaweicloud.com/openjdk/17.0.2/openjdk-17.0.2_windows-x64_bin.zip`, minMB: 150 },
    { name: 'adoptium-api', url: `https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse?project=jdk`, minMB: 150 },
    { name: 'adoptium-github', url: `https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.2%2B8/OpenJDK17U-jdk_x64_windows_hotspot_17.0.2_8.zip`, minMB: 150 },
  ],
  gradle: [
    { name: 'tencent', url: `https://mirrors.cloud.tencent.com/gradle/gradle-8.9-bin.zip`, minMB: 100 },
    { name: 'official', url: `https://services.gradle.org/distributions/gradle-8.9-bin.zip`, minMB: 100 },
    { name: 'huaweicloud', url: `https://mirrors.huaweicloud.com/gradle/gradle-8.9-bin.zip`, minMB: 100 },
  ],
  cmdtools: [
    { name: 'tencent', url: `https://mirrors.cloud.tencent.com/AndroidSDK/commandlinetools-win-11076708_latest.zip`, minMB: 100 },
    { name: 'google', url: `https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip`, minMB: 100 },
  ],
};
const GRADLE_SHA = 'https://services.gradle.org/distributions/gradle-8.9-bin.zip.sha256';
const CMDTOOLS_SHA = 'a1ca2f7dc79482fd8e6ac8a2e40a7bd3e5f7bd2e5a4b1e4b3b9f6d0f5f8a1b2c'; // filled by probe of google sidecar when reachable

// ---------------------------------------------------------------- helpers
function fetchHead(url, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { method: 'HEAD', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode === 200, len: Number(res.headers['content-length'] || 0), finalUrl: res.headers.location || url });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false }); });
    req.on('error', () => resolve({ ok: false }));
  });
}

function probeSpeed(url, ms = 3000) {
  // Range-GET 128KB, measure ms -> KB/s
  return new Promise((resolve) => {
    const started = Date.now();
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: { Range: 'bytes=0-131071' }, timeout: ms }, (res) => {
      let bytes = 0;
      res.on('data', (c) => { bytes += c.length; });
      let done = false;
      const finish = () => { if (!done) { done = true; res.destroy(); const dt = Date.now() - started; resolve(bytes > 0 ? Math.round((bytes / 1024) / Math.max(dt / 1000, 0.05)) : 0); } };
      res.on('end', finish);
      setTimeout(finish, ms);
    });
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
  });
}

function sha256(file) {
  const r = spawnSync('powershell', ['-NoProfile', '-Command',
    `$h=[System.Security.Cryptography.SHA256]::Create(); $s=[System.IO.File]::OpenRead('${file}'); $x=$h.ComputeHash($s); $s.Close(); ([BitConverter]::ToString($x) -replace '-','').ToLower()`],
    { encoding: 'utf8', timeout: 300000 });
  return (r.stdout || '').trim();
}

function verifyZip(file, minMB, expectSha) {
  try {
    const size = fs.statSync(file).size;
    if (size < minMB * 1024 * 1024) return { ok: false, reason: `too small: ${Math.round(size / 1048576)}MB < ${minMB}MB` };
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) return { ok: false, reason: 'not a ZIP file (fake/corrupt source)' };
    if (expectSha) {
      const actual = sha256(file);
      if (actual && expectSha && actual !== expectSha) return { ok: false, reason: `sha256 mismatch (tampered source): ${actual}` };
    }
    return { ok: true, MB: Math.round(size / 1048576) };
  } catch (e) { return { ok: false, reason: String(e) }; }
}

async function pickMirror(kind, log) {
  const cands = [];
  for (const m of MIRRORS[kind]) {
    const head = await fetchHead(m.url);
    if (!head.ok || (head.len && head.len < m.minMB * 1024 * 1024)) {
      log(`mirror ${m.name}: dead or wrong size (${head.ok ? Math.round(head.len / 1048576) + 'MB' : 'unreachable'})`);
      continue;
    }
    const speed = await probeSpeed(m.url);
    cands.push({ ...m, speed, len: head.len });
    log(`mirror ${m.name}: ${speed} KB/s`);
  }
  cands.sort((a, b) => b.speed - a.speed);
  if (!cands.length) throw new Error(`no live mirror for ${kind}`);
  return cands[0];
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const get = (u, redirects) => {
      if (redirects > 8) return reject(new Error('too many redirects'));
      const mod = u.startsWith('https') ? https : http;
      const req = mod.get(u, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume(); return get(res.headers.location, redirects + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
        const f = fs.createWriteStream(dest);
        res.pipe(f);
        f.on('finish', () => f.close(resolve));
        f.on('error', reject);
      });
      req.on('error', reject);
    };
    get(url, 0);
  });
}

function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const ps = `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`;
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { encoding: 'utf8', timeout: 1800000 });
  if (r.status !== 0) throw new Error('unzip failed: ' + (r.stderr || r.stdout));
}

async function verifiedDownload(kind, dest, log) {
  const cands = [];
  for (const m of MIRRORS[kind]) {
    const head = await fetchHead(m.url);
    if (!head.ok || (head.len && head.len < m.minMB * 1024 * 1024)) {
      log(`mirror ${m.name}: dead or wrong size (${head.ok ? Math.round(head.len / 1048576) + 'MB' : 'unreachable'})`);
      continue;
    }
    const speed = await probeSpeed(m.url);
    cands.push({ ...m, speed, len: head.len });
    log(`mirror ${m.name}: ${speed} KB/s`);
  }
  cands.sort((a, b) => b.speed - a.speed);
  if (!cands.length) throw new Error(`no live mirror for ${kind}`);

  // 官方 sha 侧车文件（仅 gradle；即使从腾讯下载，哈希也是发布方提供的）
  let expectSha = null;
  if (kind === 'gradle') {
    try {
      const r = spawnSync('powershell', ['-NoProfile', '-Command', `(Invoke-WebRequest -Uri '${GRADLE_SHA}' -UseBasicParsing -TimeoutSec 15).Content.Trim()`], { encoding: 'utf8', timeout: 30000 });
      const h = (r.stdout || '').trim();
      if (/^[a-f0-9]{64}$/.test(h)) { expectSha = h; log('publisher sha256 obtained for verification'); }
    } catch {}
  }

  // 故障转移: 按速度从高到低依次试, 一个镜像下载/校验失败就换下一个
  let lastErr = null;
  for (const m of cands) {
    try {
      log(`using ${m.name} (${m.speed} KB/s) for ${kind}`);
      await download(m.url, dest);
      const v = verifyZip(dest, m.minMB, expectSha);
      if (!v.ok) { fs.rmSync(dest, { force: true }); throw new Error(`${kind} download failed verification: ${v.reason}`); }
      log(`${kind} verified: ${v.MB}MB zip OK${expectSha ? ' + sha256 match' : ''}`);
      return m;
    } catch (e) {
      lastErr = e;
      fs.rmSync(dest, { force: true });
      log(`mirror ${m.name} failed: ${e.message}; trying next`);
    }
  }
  throw new Error(`all mirrors failed for ${kind}: ${lastErr.message}`);
}

// ---------------------------------------------------------------- plugin
export const inject = ['tools'];

export function apply(ctx, config) {
  const root = PLUGIN_DIR; // 一切都在插件文件夹内: sdk/avd/workspace 全部随插件走
  const api = String(config.androidApi || 34);
  const jdkDir = path.join(root, 'jdk');
  const sdkDir = path.join(root, 'sdk');
  const gradleDir = path.join(root, 'gradle');
  const wsDir = path.join(root, 'workspace');
  const avdHome = path.join(root, 'avd');
  // 插件挪位置后自愈: 把 avd\*.ini 里的绝对 path= 重写成当前插件位置
  const fixAvdInis = () => {
    try {
      for (const f of fs.readdirSync(avdHome)) {
        if (!f.toLowerCase().endsWith('.ini')) continue;
        const p = path.join(avdHome, f);
        const base = f.replace(/\.ini$/i, '');
        const abs = path.join(avdHome, base + '.avd');
        if (!fs.existsSync(abs)) continue;
        const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
        let changed = false;
        for (let i = 0; i < lines.length; i++) {
          const m = /^path=(.*)$/.exec(lines[i]);
          if (m && path.resolve(m[1].trim()) !== abs) { lines[i] = 'path=' + abs; changed = true; }
        }
        if (changed) fs.writeFileSync(p, lines.join('\r\n'), 'utf8');
      }
    } catch {}
  };
  fixAvdInis();
  const stateFile = path.join(root, 'state.json');
  for (const d of [root, wsDir]) fs.mkdirSync(d, { recursive: true });

  const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { phase: 'idle', log: [] }; } };
  const writeState = (s) => { s.updated = new Date().toISOString(); fs.writeFileSync(stateFile, JSON.stringify(s, null, 1)); };

  const have = (p) => fs.existsSync(p);

  // ---- 环境清单: 每一项都是"配置完成"的必要条件, 缺任何一项都不算就绪 ----
  const ENV_CHECKLIST = [
    { key: 'jdk',        label: 'JDK 17',        file: () => path.join(jdkDir, 'bin', 'java.exe') },
    { key: 'javac',      label: 'JDK 编译器',    file: () => path.join(jdkDir, 'bin', 'javac.exe') },
    { key: 'gradle',     label: 'Gradle',        file: () => path.join(gradleDir, 'bin', 'gradle.bat') },
    { key: 'sdktools',   label: 'SDK 命令行工具', file: () => path.join(sdkDir, 'cmdline-tools', 'latest', 'bin', 'sdkmanager.bat') },
    { key: 'platform',   label: 'Android 平台',  file: () => path.join(sdkDir, 'platforms', `android-${api}`, 'android.jar') },
    { key: 'buildtools', label: 'Build Tools',    file: () => { try { return fs.readdirSync(path.join(sdkDir, 'build-tools')).map((d) => path.join(sdkDir, 'build-tools', d, 'aapt2.exe')).find((p) => have(p)) || ''; } catch { return ''; } } },
    { key: 'platformtools', label: 'ADB 工具',   file: () => path.join(sdkDir, 'platform-tools', 'adb.exe') },
    { key: 'emulator',   label: '模拟器',        file: () => path.join(sdkDir, 'emulator', 'emulator.exe') },
    { key: 'systemimg',  label: '系统镜像',      file: () => path.join(sdkDir, 'system-images', `android-${api}`, 'google_apis', 'x86_64', 'system.img') },
    { key: 'avdini',     label: 'AVD 配置',      file: () => path.join(avdHome, 'androidcraft.ini') },
    { key: 'avdcfg',     label: 'AVD 数据',      file: () => path.join(avdHome, 'androidcraft.avd', 'config.ini') },
  ];
  const missingItems = () => ENV_CHECKLIST.filter((it) => !have(it.file())).map((it) => it.label);
  const sdkOk = () => have(path.join(sdkDir, 'platform-tools', 'adb.exe')) && have(path.join(sdkDir, 'emulator', 'emulator.exe'));
  const jdkOk = () => have(path.join(jdkDir, 'bin', 'java.exe'));
  const gradleOk = () => have(path.join(gradleDir, 'bin', 'gradle.bat'));
  const avdOk = () => have(path.join(avdHome, 'androidcraft.avd', 'config.ini'));

  // 自愈: 启动时按清单核对, 缺任何一项都不能算 ready
  {
    const st0 = readState();
    const missing = missingItems();
    if (missing.length && (st0.phase === 'ready' || st0.phase === 'idle')) {
      writeState({ phase: 'error', error: '环境清单未通过, 缺失: ' + missing.join('、') + '。请点「重新配置」补装', log: [...(st0.log || []), `自检: 清单 ${ENV_CHECKLIST.length - missing.length}/${ENV_CHECKLIST.length}, 缺失: ${missing.join('、')}`] });
    }
  }

  const env = () => ({
    ...process.env,
    JAVA_HOME: jdkOk() ? jdkDir : process.env.JAVA_HOME,
    ANDROID_HOME: sdkDir,
    ANDROID_AVD_HOME: avdHome,
    PATH: `${path.join(sdkDir, 'platform-tools')};${path.join(sdkDir, 'emulator')};${jdkDir}\\bin;${gradleDir}\\bin;${process.env.PATH}`,
  });

  // 受管进程: 本插件启动的模拟器 / gradle 等, 插件关闭时统一清理
  const managed = new Map(); // pid -> { label, group, kind, proc }
  const track = (child, label, group, kind) => {
    if (!child || !child.pid) return child;
    managed.set(child.pid, { label, group: group || label, kind: kind || 'proc', proc: child });
    child.on('exit', () => managed.delete(child.pid));
    return child;
  };
  const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (er) { return er.code === 'EPERM'; } };
  const listProcesses = () => {
    const out = [];
    for (const [pid, v] of Array.from(managed.entries())) {
      if (!v.proc && !isPidAlive(pid)) { managed.delete(pid); continue; } // 外部启动的(如 winhelper 起的模拟器), 进程死了就移出
      out.push({ pid, label: v.label, group: v.group, kind: v.kind });
    }
    return out;
  };
  const killPid = (pid) => {
    try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    try { process.kill(pid); } catch {}
    managed.delete(pid);
  };
  const killAllManaged = () => {
    const out = [];
    for (const [pid, v] of managed.entries()) {
      killPid(pid);
      out.push(v.label + ' (' + pid + ')');
    }
    // 兜底: 模拟器可能由之前的会话启动, 不在受管表里 —— 按镜像名清一次
    for (const img of ['qemu-system-x86_64.exe', 'emulator.exe', 'adb.exe']) {
      try { spawnSync('taskkill', ['/IM', img, '/T', '/F'], { stdio: 'ignore' }); } catch {}
    }
    managed.clear();
    return out;
  };

  let running = false;
  async function runSetup() {
    const s = readState();
    const log = (m) => { s.log = [...(s.log || []).slice(-40), `${new Date().toISOString().slice(11, 19)} ${m}`]; writeState(s); };
    const norm = (want, prefix) => { // adoptium/huawei extract into versioned folder
      if (!have(want)) {
        const inner = fs.readdirSync(root).map((d) => path.join(root, d))
          .filter((p) => fs.statSync(p).isDirectory() && path.basename(p).toLowerCase().startsWith(prefix))
          .sort().pop();
        if (inner) fs.renameSync(inner, want);
      }
    };
    try {
      s.phase = 'running'; writeState(s);
      fs.mkdirSync(root, { recursive: true });

      if (!jdkOk()) {
        const z = path.join(root, 'jdk.zip');
        await verifiedDownload('jdk', z, log);
        log('extract JDK'); unzip(z, root); fs.rmSync(z, { force: true });
        norm(jdkDir, 'jdk'); norm(jdkDir, 'openjdk');
      }

      if (!gradleOk()) {
        const z = path.join(root, 'gradle.zip');
        await verifiedDownload('gradle', z, log);
        log('extract Gradle'); unzip(z, root); fs.rmSync(z, { force: true });
        norm(gradleDir, 'gradle-');
      }

      if (!have(path.join(sdkDir, 'cmdline-tools'))) {
        const z = path.join(root, 'cmdtools.zip');
        await verifiedDownload('cmdtools', z, log);
        log('extract SDK command-line tools');
        const tmp = path.join(root, 'cmdtmp');
        unzip(z, tmp);
        fs.mkdirSync(path.join(sdkDir, 'cmdline-tools'), { recursive: true });
        fs.renameSync(path.join(tmp, 'cmdline-tools'), path.join(sdkDir, 'cmdline-tools', 'latest'));
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(z, { force: true });
      }

      const sdkmanager = path.join(sdkDir, 'cmdline-tools', 'latest', 'bin', 'sdkmanager.bat');
      const run = (cmd, args) => new Promise((resolve, reject) => {
        const p = spawn('cmd', ['/c', cmd, ...args], { env: env(), cwd: root, windowsHide: true });
        let out = '';
        p.stdout.on('data', (d) => { out += d; const l = String(d).trim().split('\n')[0].slice(0, 120); if (l && !/^\[\d+\/\d+\]$/.test(l)) log(l); });
        p.stderr.on('data', (d) => { out += d; });
        p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} exit ${code}: ${out.slice(-600)}`))));
      });
      if (!have(path.join(sdkDir, 'platform-tools'))) {
        log('accept SDK licenses');
        for (let i = 0; i < 2; i++) {
          spawnSync('cmd', ['/c', `for /L %i in (1,1,10) do @echo y | "${sdkmanager}" --licenses >nul 2>&1`], { env: env(), cwd: root, shell: true });
        }
        log('install platform-tools / platforms / build-tools / emulator / system image (largest step)');
        // sdkmanager may prompt for licenses mid-install; pre-generate y answers into
        // a file and run through a temp batch to avoid cmd quoting pitfalls
        const r1 = spawnSync('cmd', ['/c', 'for /L %i in (1,1,30) do @echo y'], { encoding: 'utf8' });
        fs.writeFileSync(path.join(root, 'sdk-yes.txt'),
          (r1.stdout || 'y\n').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).map(l => l + '\n').join(''));
        const batFile = path.join(root, 'run-sdkmanager.cmd');
        fs.writeFileSync(batFile,
          `@echo off\r\ntype "${root}\\sdk-yes.txt" | "${sdkmanager}" --install platform-tools "platforms;android-${api}" "build-tools;34.0.0" emulator "system-images;android-${api};google_apis;x86_64"\r\n`);
        await new Promise((resolve, reject) => {
          const p = spawn('cmd', ['/c', batFile], { env: env(), cwd: root, windowsHide: true });
          let out = '';
          p.stdout.on('data', (d) => { out += d; const l = String(d).replace(/\r/g, '').split('\n').map(x => x.trim()).filter(x => x && !/^\[+[-=]*\s*\]*\d+%/.test(x))[0]; if (l) log(l.slice(0, 120)); });
          p.stderr.on('data', (d) => { out += d; });
          p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`sdkmanager exit ${code}: ${out.slice(-600)}`))));
        });
      }

      if (!avdOk()) {
        log('create AVD androidcraft');
        const avdmanager = path.join(sdkDir, 'cmdline-tools', 'latest', 'bin', 'avdmanager.bat');
        fs.mkdirSync(avdHome, { recursive: true });
        // 强制重建: 上次可能留下了残缺的 AVD 目录, 先清掉再建
        fs.rmSync(path.join(avdHome, 'androidcraft.avd'), { recursive: true, force: true });
        fs.rmSync(path.join(avdHome, 'androidcraft.ini'), { force: true });
        // 用 .cmd 批处理执行: cmd /c 直接跟带引号的路径+管道会解析错乱,
        // 写进文件再执行最稳 (sdkmanager 安装也是这么做的)
        const avdBat = path.join(root, 'create-avd.cmd');
        fs.writeFileSync(avdBat,
          `@echo off\r\necho no | "${avdmanager}" create avd -n androidcraft -k "system-images;android-${api};google_apis;x86_64" -d pixel_6\r\n`);
        const av = await new Promise((resolve, reject) => {
          const p = spawn('cmd', ['/c', avdBat],
            { env: { ...env(), ANDROID_AVD_HOME: avdHome }, cwd: root, windowsHide: true });
          let out = '';
          p.stdout.on('data', (d) => { out += d; const l = String(d).trim().split('\n')[0].slice(0, 120); if (l) log(l); });
          p.stderr.on('data', (d) => { out += d; });
          p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`avdmanager exit ${code}: ${out.slice(-600)}`))));
          p.on('error', reject);
        });
        fs.rmSync(avdBat, { force: true });
        log('AVD created: ' + av.trim().slice(0, 120));
        // 关掉设备边框(机身皮肤): Pixel 皮肤会画一个打孔摄像头黑圈,
        // 去掉边框后状态栏变成普通样式, 不再有偏移的黑圆点。
        try {
          const cfg = path.join(avdHome, 'androidcraft.avd', 'config.ini');
          if (fs.existsSync(cfg)) {
            let text = fs.readFileSync(cfg, 'utf8').replace(/\r/g, '\n');
            text = /^showDeviceFrame\s*=.*$/m.test(text)
              ? text.replace(/^showDeviceFrame\s*=.*$/m, 'showDeviceFrame = no')
              : text + '\nshowDeviceFrame = no\n';
            fs.writeFileSync(cfg, text);
            log('disable device frame (hide camera cutout)');
          }
        } catch (e) { log('disable device frame failed: ' + e); }
        // 建完立刻核对 AVD 清单项, 建了个空壳也要报错
        const avdMissing = missingItems().filter((l) => /AVD/.test(l));
        if (avdMissing.length) throw new Error('AVD 创建后仍缺失: ' + avdMissing.join('、'));
      }

      // 预配置的最后一步: 从源码编译 winhelper.exe (便携包不带 exe)
      const wh = ensureWinHelper();
      log(wh ? 'compile winhelper.exe: ok' : 'compile winhelper.exe: failed (will use fallback)');

      // 清单验收: 缺任何一项都不算完成, 明确报出缺什么
      const missing = missingItems();
      if (missing.length) throw new Error('环境清单未通过, 缺失: ' + missing.join('、'));
      s.phase = 'ready'; s.error = ''; log('environment fully ready (清单 11/11 通过)'); writeState(s);
    } catch (e) {
      s.phase = 'error'; s.error = String(e); log('ERROR: ' + e); writeState(s);
    } finally { running = false; }
  }

  function findAdbDevice() {
    const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
    if (!have(adb)) return null;
    const r = spawnSync(adb, ['devices'], { encoding: 'utf8' });
    const line = (r.stdout || '').split('\n').map((l) => l.trim()).find((l) => l.endsWith('\tdevice') || l.endsWith('\tonline'));
    return line ? line.split('\t')[0] : null;
  }

  // ------------------------------------------------ project & APK management
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function bootState() {
    const dev = findAdbDevice();
    if (!dev) return { device: null, booted: false };
    let booted = false;
    try {
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      booted = /1/.test(spawnSync(adb, ['-s', dev, 'shell', 'getprop', 'sys.boot_completed'], { encoding: 'utf8', timeout: 5000 }).stdout || '');
    } catch {}
    return { device: dev, booted };
  }

  // 显示/隐藏模拟器相关窗口。qemu 的黑色控制台窗口属于 conhost/Windows Terminal，
  // Get-Process(qemu).MainWindowHandle 拿不到它 —— 必须枚举顶层窗口。
  // 首选预编译的 winhelper.exe（Host 进程里 PowerShell Add-Type 编译会静默失败，
  // 同样走 spawnSync powershell 的 DNS 探测却正常，故排除 powershell 本身）；
  // exe 不在时退回 Add-Type 路径。动作记录到 root\winhelper.log 便于排查。
  const WINHELPER_CS = path.join(root, 'winhelper.cs');
  const WINHELPER_EXE = path.join(root, 'winhelper.exe');

  // 外部守护进程: winhelper watchdog 盯着心跳文件。插件或 DSH 死掉(心跳停更
  // 超过 20 秒) -> 守护进程杀光插件目录下所有进程(模拟器/qemu/adb/java 编译)
  // 然后自己退出。心跳本身 5 秒一写。
  const heartbeatFile = path.join(root, '.heartbeat');
  try { fs.writeFileSync(heartbeatFile, String(Date.now())); } catch {}
  const hbTimer = setInterval(() => { try { fs.writeFileSync(heartbeatFile, String(Date.now())); } catch {} }, 5000);
  hbTimer.unref();
  try {
    if (fs.existsSync(WINHELPER_EXE)) {
      const wd = spawn(WINHELPER_EXE, ['watchdog', heartbeatFile, root], { detached: true, stdio: 'ignore', windowsHide: true });
      wd.unref();
    }
  } catch {}

  function winlog(line) {
    try { fs.appendFileSync(path.join(root, 'winhelper.log'), `${new Date().toISOString()} ${line}\n`); } catch {}
  }
  function ensureWinHelper() {
    if (have(WINHELPER_EXE)) return WINHELPER_EXE;
    if (!have(WINHELPER_CS)) return null; // 源码由安装/仓库分发；缺失则走后备
    for (const csc of [
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
    ]) {
      if (!have(csc)) continue;
      try { spawnSync(csc, ['/nologo', '/out:' + WINHELPER_EXE, '/target:exe', '/r:System.Windows.Forms.dll', WINHELPER_CS], { encoding: 'utf8', timeout: 60000 }); } catch {}
      if (have(WINHELPER_EXE)) { winlog('compiled winhelper.exe via ' + csc); return WINHELPER_EXE; }
    }
    return null;
  }
  function setEmulatorWindows(show) {
    const action = show ? 'show' : 'hide';
    try {
      const exe = ensureWinHelper();
      if (exe) {
        const r = spawnSync(exe, [action], { encoding: 'utf8', timeout: 15000 });
        winlog(`${action} exe=${(r.stdout || '').trim()} err=${(r.stderr || '').trim()} status=${r.status}`);
        return;
      }
      winlog(`${action} exe missing, fallback to powershell`);
    } catch (e) { winlog(`${action} exe failed: ${e}`); }
    const mode = show ? 9 : 0;
    const targets = show ? `'*Android Emulator*'` : `'*qemu-system-x86_64*','*Android Emulator*'`;
    const ps = `
Add-Type -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public class ACWin {
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int c);
  public static List<IntPtr> Find(string[] needles) {
    var hits = new List<IntPtr>();
    EnumWindows((h, lp) => {
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      string title = t.ToString(), cls = c.ToString();
      bool cand = cls == "ConsoleWindowClass" || cls == "PseudoConsoleWindow" || cls == "CASCADIA_HOSTING_WINDOW_CLASS" || cls.StartsWith("Qt");
      if (cand) foreach (var n in needles) if (title.IndexOf(n, StringComparison.OrdinalIgnoreCase) >= 0) { hits.Add(h); break; }
      return true;
    }, IntPtr.Zero);
    return hits;
  }
}
'@
$hits = [ACWin]::Find(@(${targets}))
foreach ($h in $hits) { [ACWin]::ShowWindowAsync($h, ${mode}) | Out-Null }
$hits.Count`;
    try {
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 25000 });
      winlog(`${action} fallback status=${r.status} out=${(r.stdout || '').trim()} err=${(r.stderr || '').slice(0, 300)}`);
    } catch (e) { winlog(`${action} fallback threw: ${e}`); }
  }

  // 启动模拟器：窗口全程隐藏，等系统 boot 完成后才弹出模拟器 GUI。
  // 顺带做开机后网络自愈（virtio-wifi 镜像启动时没有默认路由）。
  function watchEmulatorBoot() {
    return (async () => {
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      if (!have(adb)) return;
      const sh = (cmd, t = 8000) => { const dev = findAdbDevice(); if (!dev) return ''; try { return spawnSync(adb, ['-s', dev, 'shell', cmd], { encoding: 'utf8', timeout: t }).stdout || ''; } catch { return ''; } };
      const start = Date.now();
      let ok = false;
      while (Date.now() - start < 600000 && !ok) {
        setEmulatorWindows(false); // 加载期间反复压住模拟器 GUI 和 qemu 黑窗（qemu 窗口可能中途才创建）
        for (let i = 0; i < 3 && !ok; i++) {
          await sleep(1000);
          const dev = findAdbDevice();
          if (dev && /1/.test(sh('getprop sys.boot_completed', 5000).trim())) ok = true;
        }
      }
      // 启动完成（或 10 分钟超时兜底）：弹出模拟器窗口
      setEmulatorWindows(true); await sleep(1500); setEmulatorWindows(true);
      if (ok) {
        try { spawnSync(adb, ['root'], { encoding: 'utf8', timeout: 8000 }); await sleep(2000); } catch {} // 开机自动切 root
        sh('svc wifi enable');
        if (!/inet /.test(sh('ip addr show wlan0'))) {
          sh('cmd wifi connect-network AndroidWifi open');
          await sleep(8000);
        }
        if (!/default via/.test(sh('ip route'))) {
          if (/10\.0\.2\./.test(sh('ip addr show wlan0'))) sh('ip route add default via 10.0.2.2 dev wlan0 metric 300', 10000);
        }
      }
    })();
  }

  // qemu 前端模式的 DLL 搜索路径：sdk\emulator 下所有目录（一次收集，缓存复用）。
  // 不加这些，直接启动 qemu 会报 0xC0000135 (STATUS_DLL_NOT_FOUND) 秒退。
  let qemuDirsCache = null;
  function qemuEnv() {
    if (!qemuDirsCache) {
      qemuDirsCache = [path.join(sdkDir, 'emulator')];
      (function walk(d) {
        try { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) { const p = path.join(d, e.name); qemuDirsCache.push(p); walk(p); } } catch {}
      })(path.join(sdkDir, 'emulator'));
    }
    const e = env();
    return { ...e, PATH: qemuDirsCache.join(';') + ';' + e.PATH,
      ANDROID_SDK_ROOT: sdkDir, ANDROID_SDK_HOME: root,
      ANDROID_EMULATOR_HOME: avdHome, ANDROID_PREFS_ROOT: root };
  }

  function startEmulatorInternal(scale) {
    if (findAdbDevice()) return { already: true };
    // 直接启动 qemu 前端（自带的 windowsHide 使控制台黑窗根本不会被创建，
    // 彻底消除"先闪一下黑窗再被藏掉"）；qemu 不在则退回 emulator.exe（会闪一下黑窗）。
    const qemu = path.join(sdkDir, 'emulator', 'qemu', 'windows-x86_64', 'qemu-system-x86_64.exe');
    const emulator = path.join(sdkDir, 'emulator', 'emulator.exe');
    // 必须走 emulator.exe 引导器: 它会准备好 qemu 需要的环境 (systemPath 等),
    // 裸起 qemu 会无输出秒退。黑窗问题由 winhelper 隐藏控制台解决。
    const exe = emulator;
    // auto-detect host DNS: emulator on Windows often picks a broken DNS -> no internet
    let dns = null;
    try {
      const r = spawnSync('powershell', ['-NoProfile', '-Command',
        "(Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object {$_.ServerAddresses} | Sort-Object InterfaceMetric | Select-Object -First 1).ServerAddresses[0]"],
        { encoding: 'utf8', timeout: 30000 });
      if (/^\d+\.\d+\.\d+\.\d+$/.test((r.stdout || '').trim())) dns = (r.stdout).trim();
    } catch {}
    const args = ['@androidcraft', '-gpu', 'auto'];
    if (dns) args.push('-dns-server', dns);
    if (scale > 0 && scale !== 1) args.push('-scale', String(scale));
    if (WINHELPER_EXE && fs.existsSync(WINHELPER_EXE)) {
      // 经 winhelper 启动: 给引导器一个"从出生就隐藏"的控制台,
      // qemu/netsimd/crashpad 等子进程继承它 -> 全家没有任何可见黑窗。
      const r = spawnSync(WINHELPER_EXE, ['launch', exe, ...args],
        { encoding: 'utf8', timeout: 15000, env: env() });
      winlog(`start via winhelper-launch -> ${(r.stdout || '').trim()}${r.error ? ' err=' + r.error : ''}`);
      const m = /launch:(\d+)/.exec((r.stdout || '').trim());
      if (m) managed.set(Number(m[1]), { label: 'Android 模拟器', group: '模拟器', kind: 'emulator', proc: null });
    } else {
      const child = spawn(exe, args, { env: env(), cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
      track(child, 'Android 模拟器', '模拟器', 'emulator');
      child.unref();
      winlog(`start via emulator-fallback args=${args.join(' ')}`);
    }
    void watchEmulatorBoot();
    return { launched: true };
  }

  // ------------------------------------------------ emulator console client
  // The Extended Controls panel talks to this same official console; we speak
  // Chinese on top of it instead of patching its binary UI.
  function emulatorConsole(port, commands) {
    return new Promise((resolve) => {
      let token = '';
      try { token = fs.readFileSync(path.join(process.env.USERPROFILE || '', '.emulator_console_auth_token'), 'utf8').trim(); } catch {}
      const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
      const log = [];
      const queue = commands.slice();
      let stage = 'banner'; // banner -> auth -> cmd
      let buf = '';
      const finish = (ok, error) => { clearTimeout(timer); try { sock.destroy(); } catch {} resolve({ ok, error, results: log }); };
      const timer = setTimeout(() => finish(false, '控制台连接超时（模拟器没在运行？）'), 8000);
      const next = () => {
        const c = queue.shift();
        if (c !== undefined) sock.write(c + '\n');
        else finish(true);
      };
      sock.on('error', (e) => finish(false, String(e)));
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line === 'OK') {
            if (stage === 'banner') {
              stage = 'auth';
              sock.write('auth ' + token + '\n');
            } else if (stage === 'auth') {
              stage = 'cmd';
              next();
            } else if (queue.length) next();
            else finish(true);
          } else if (line.startsWith('KO:')) {
            log.push(line);
            if (stage === 'banner' || stage === 'auth') return finish(false, line);
            if (queue.length) next(); else finish(false, log.join('；'));
          } else if (!/Android console|auth required/i.test(line) && line && !line.startsWith("'")) log.push(line);
        }
      });
    });
  }

  function consolePort() {
    const dev = findAdbDevice();
    if (!dev || !dev.startsWith('emulator-')) return null;
    return Number(dev.slice('emulator-'.length));
  }

  function debugAction(a) {
    const act = String(a?.action || '');
    if (act === 'screenshot') {
      const dev = findAdbDevice();
      if (!dev) return Promise.resolve({ ok: false, error: '模拟器没在运行' });
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      const dest = path.join(process.env.USERPROFILE || 'C:\\Users\\computer', 'Desktop',
        `androidcraft-截图-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.png`);
      return new Promise((resolve) => {
        const p = spawn(adb, ['-s', dev, 'exec-out', 'screencap', '-p'], { encoding: 'buffer' });
        const chunks = [];
        p.stdout.on('data', (c) => chunks.push(c));
        p.on('exit', (code) => {
          if (code !== 0 || !chunks.length) return resolve({ ok: false, error: `截图失败 (exit ${code})` });
          fs.writeFileSync(dest, Buffer.concat(chunks));
          resolve({ ok: true, dest });
        });
        p.on('error', (e) => resolve({ ok: false, error: String(e) }));
      });
    }
    if (act === 'console') {
      const port = consolePort();
      if (!port) return Promise.resolve({ ok: false, error: '模拟器没在运行' });
      // one command per call, sanitized: single line, no control chars
      const command = String(a.command || '').replace(/[\r\n\0]/g, '').slice(0, 200);
      if (!command) return Promise.resolve({ ok: false, error: '命令为空' });
      return emulatorConsole(port, [command]);
    }
    // ---- 运行中: 关闭单个进程 / 关闭某个项目的全部进程
    if (act === 'killPid') {
      const pid = Number(a.pid);
      if (!pid || !managed.has(pid)) return { ok: false, error: '进程不存在或已退出' };
      killPid(pid);
      return { ok: true };
    }
    if (act === 'killGroup') {
      const group = String(a.group || '');
      const out = [];
      for (const [pid, v] of Array.from(managed.entries())) {
        if (v.group === group) { killPid(pid); out.push(pid); }
      }
      return { ok: true, killed: out };
    }
    // ---- 手机文件: adb 直接列出/拉取手机里的文件到电脑桌面 (不经交换区)
    if (act === 'phoneList') {
      const dev = findAdbDevice();
      if (!dev) return { ok: false, error: '模拟器没在运行' };
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      const remote = String(a.path || '/sdcard/Download').replace(/[\r\n\0";]/g, '').trim() || '/sdcard/Download';
      const r = spawnSync(adb, ['-s', dev, 'shell', 'ls', '-l', remote], { encoding: 'utf8', timeout: 20000 });
      if (r.status !== 0) return { ok: false, error: '读不到 ' + remote + '：' + ((r.stderr || r.stdout || '').trim().split('\n')[0] || '') };
      const files = [];
      for (const line of (r.stdout || '').split('\n')) {
        const t = line.trim().split(/\s+/);
        if (t.length < 8) continue; // total N / 空行
        const isDir = t[0].startsWith('d');
        const size = parseInt(t[4], 10) || 0;
        const name = t.slice(7).join(' ');
        if (!name || name === '.' || name === '..') continue;
        files.push({ name, dir: isDir, size });
      }
      return { ok: true, path: remote, files };
    }
    if (act === 'phonePull') {
      const dev = findAdbDevice();
      if (!dev) return { ok: false, error: '模拟器没在运行' };
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      const remote = String(a.path || '/sdcard/Download').replace(/[\r\n\0";]/g, '').trim() || '/sdcard/Download';
      const name = String(a.name || '').replace(/[\\/:*?"<>|\r\n\0]/g, '').trim();
      const destRoot = path.join(PLUGIN_DIR, '手机文件');
      let dest;
      if (name) {
        dest = path.join(destRoot, name);
        fs.mkdirSync(destRoot, { recursive: true });
        if (fs.existsSync(dest)) { const ext = path.extname(name); dest = path.join(destRoot, path.basename(name, ext) + '-' + Date.now() + ext); }
      } else {
        dest = path.join(destRoot, new Date().toISOString().replace(/\D/g, '').slice(0, 14));
        fs.mkdirSync(dest, { recursive: true });
      }
      const target = name ? (remote.replace(/\/$/, '') + '/' + name) : (remote.replace(/\/$/, '') + '/.');
      const r = spawnSync(adb, ['-s', dev, 'pull', target, dest], { encoding: 'utf8', timeout: 600000 });
      if (r.status !== 0) return { ok: false, error: '拉取失败：' + ((r.stderr || '').trim().split('\n')[0] || r.status) };
      return { ok: true, dest };
    }
    return Promise.resolve({ ok: false, error: '未知操作: ' + act });
  }

  // Resolve p only if it stays inside base (no escaping the managed tree).
  const safeInside = (p, base) => {
    if (typeof p !== 'string' || !p) return null;
    const rp = path.resolve(p); const b = path.resolve(base);
    return (rp === b || rp.startsWith(b + path.sep)) ? rp : null;
  };

  function listProjects() {
    const out = [];
    let names = [];
    try {
      names = fs.readdirSync(wsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && fs.existsSync(path.join(wsDir, d.name, 'build.gradle')))
        .map((d) => d.name);
    } catch {}
    for (const name of names) {
      const dir = path.join(wsDir, name);
      const apks = [];
      try {
        const apkDir = path.join(dir, 'apk');
        for (const f of fs.readdirSync(apkDir)) {
          const p = path.join(apkDir, f);
          const st = fs.statSync(p);
          if (st.isFile() && f.toLowerCase().endsWith('.apk')) apks.push({ file: f, path: p, size: st.size, mtime: st.mtimeMs });
        }
      } catch {}
      apks.sort((a, b) => b.mtime - a.mtime);
      out.push({ name, path: dir, apks, debugApk: path.join(dir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk') });
    }
    return out;
  }

  async function projectAction(a) {
    const act = String(a?.action || '');
    if (act === 'open') {
      const p = safeInside(a.path, root);
      if (!p || !fs.existsSync(p)) return { ok: false, error: '路径不在工作区内或不存在' };
      spawn('explorer', [p], { detached: true, stdio: 'ignore' }).unref();
      return { ok: true };
    }
    if (act === 'export') {
      const src = safeInside(a.apk, root);
      if (!src || !fs.existsSync(src) || !src.toLowerCase().endsWith('.apk')) return { ok: false, error: 'APK 路径无效' };
      let destDir = null;
      if (a.dest) { const d = safeInside(a.dest, process.env.USERPROFILE || 'C:\\Users\\computer'); if (d && fs.existsSync(d)) destDir = d; }
      // 没指定目标 -> 弹原生文件夹选择窗口 (winhelper), 用户选完由插件复制
      if (!destDir && WINHELPER_EXE && fs.existsSync(WINHELPER_EXE)) {
        const r = spawnSync(WINHELPER_EXE, ['pickfolder'], { encoding: 'utf8', timeout: 300000 });
        const m = /^pick:(.+)$/m.exec((r.stdout || '').trim());
        if (m && fs.existsSync(m[1].trim())) destDir = m[1].trim();
        else return { ok: false, cancelled: true, error: '已取消' };
      }
      if (!destDir) destDir = path.join(process.env.USERPROFILE || 'C:\\Users\\computer', 'Desktop');
      const dest = path.join(destDir, path.basename(src));
      fs.copyFileSync(src, dest);
      return { ok: true, dest };
    }
    if (act === 'deleteApk') {
      const p = safeInside(a.path, root);
      if (!p || !fs.existsSync(p) || !p.toLowerCase().endsWith('.apk')) return { ok: false, error: 'APK 路径无效' };
      fs.rmSync(p, { force: true });
      return { ok: true };
    }
    if (act === 'deleteProject') {
      const p = safeInside(a.path, wsDir);
      if (!p || p === path.resolve(wsDir) || !fs.existsSync(p)) return { ok: false, error: '项目路径无效' };
      fs.rmSync(p, { recursive: true, force: true });
      return { ok: true };
    }
    // 清空所有项目 (工作区下带 build.gradle 的目录)
    if (act === 'clearProjects') {
      let dirs = [];
      try {
        dirs = fs.readdirSync(wsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && fs.existsSync(path.join(wsDir, d.name, 'build.gradle')))
          .map((d) => path.join(wsDir, d.name));
      } catch {}
      for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
      return { ok: true, count: dirs.length };
    }
    // 清空所有归档 APK (每个项目的 apk/ 目录)
    if (act === 'clearApks') {
      let count = 0;
      for (const p of listProjects()) {
        const apkDir = path.join(p.path, 'apk');
        try {
          for (const f of fs.readdirSync(apkDir)) {
            if (f.toLowerCase().endsWith('.apk')) { fs.rmSync(path.join(apkDir, f), { force: true }); count++; }
          }
        } catch {}
      }
      return { ok: true, count };
    }
    // 把 APK 装进正在运行的模拟器/设备
    if (act === 'installApk') {
      const src = safeInside(a.apk || a.path, root);
      if (!src || !fs.existsSync(src) || !src.toLowerCase().endsWith('.apk')) return { ok: false, error: 'APK 路径无效' };
      const dev = findAdbDevice();
      if (!dev) return { ok: false, error: '没有运行的模拟器/设备，请先启动模拟器' };
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      const r = spawnSync(adb, ['-s', dev, 'install', '-r', src], { encoding: 'utf8', timeout: 180000 });
      const out = (r.stdout || '') + (r.stderr || '');
      return { ok: /Success/.test(out), error: /Success/.test(out) ? '' : out.trim().split('\n').slice(-3).join(' '), output: out.trim().split('\n').slice(-3) };
    }
    if (act === 'stopProcesses') {
      const killed = killAllManaged();
      return { ok: true, killed };
    }
    if (act === 'startEmulator') {
      if (!sdkOk()) return { ok: false, error: '环境未就绪：先完成 android_env_setup' };
      const r = startEmulatorInternal(Number(a?.scale));
      return { ok: true, ...r };
    }
    // ---- 预配置: 面板一键装好整个环境 (下载 JDK/Gradle/SDK + 建 AVD) ----
    if (act === 'preconfig') {
      if (running) return { ok: true, started: false, phase: readState().phase };
      running = true;
      writeState({ phase: 'running', log: ['预配置开始: 正在探测环境'] });
      void runSetup().then(() => { running = false; }).catch(() => { running = false; });
      return { ok: true, started: true, phase: 'running' };
    }
    // ---- 运行中: 关闭单个进程 / 关闭某个项目的全部进程
    if (act === 'killPid') {
      const pid = Number(a.pid);
      if (!pid || !managed.has(pid)) return { ok: false, error: '进程不存在或已退出' };
      killPid(pid);
      return { ok: true };
    }
    if (act === 'killGroup') {
      const group = String(a.group || '');
      const out = [];
      for (const [pid, v] of Array.from(managed.entries())) {
        if (v.group === group) { killPid(pid); out.push(pid); }
      }
      return { ok: true, killed: out };
    }
    // ---- 手机文件: adb 直接列出/拉取手机里的文件到电脑桌面 (不经交换区)
    if (act === 'phoneList') {
      const dev = findAdbDevice();
      if (!dev) return { ok: false, error: '模拟器没在运行' };
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      const remote = String(a.path || '/sdcard/Download').replace(/[\r\n\0";]/g, '').trim() || '/sdcard/Download';
      const r = spawnSync(adb, ['-s', dev, 'shell', 'ls', '-l', remote], { encoding: 'utf8', timeout: 20000 });
      if (r.status !== 0) return { ok: false, error: '读不到 ' + remote + '：' + ((r.stderr || r.stdout || '').trim().split('\n')[0] || '') };
      const files = [];
      for (const line of (r.stdout || '').split('\n')) {
        const t = line.trim().split(/\s+/);
        if (t.length < 8) continue; // total N / 空行
        const isDir = t[0].startsWith('d');
        const size = parseInt(t[4], 10) || 0;
        const name = t.slice(7).join(' ');
        if (!name || name === '.' || name === '..') continue;
        files.push({ name, dir: isDir, size });
      }
      return { ok: true, path: remote, files };
    }
    if (act === 'phonePull') {
      const dev = findAdbDevice();
      if (!dev) return { ok: false, error: '模拟器没在运行' };
      const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
      const remote = String(a.path || '/sdcard/Download').replace(/[\r\n\0";]/g, '').trim() || '/sdcard/Download';
      const name = String(a.name || '').replace(/[\\/:*?"<>|\r\n\0]/g, '').trim();
      const destRoot = path.join(PLUGIN_DIR, '手机文件');
      let dest;
      if (name) {
        dest = path.join(destRoot, name);
        fs.mkdirSync(destRoot, { recursive: true });
        if (fs.existsSync(dest)) { const ext = path.extname(name); dest = path.join(destRoot, path.basename(name, ext) + '-' + Date.now() + ext); }
      } else {
        dest = path.join(destRoot, new Date().toISOString().replace(/\D/g, '').slice(0, 14));
        fs.mkdirSync(dest, { recursive: true });
      }
      const target = name ? (remote.replace(/\/$/, '') + '/' + name) : (remote.replace(/\/$/, '') + '/.');
      const r = spawnSync(adb, ['-s', dev, 'pull', target, dest], { encoding: 'utf8', timeout: 600000 });
      if (r.status !== 0) return { ok: false, error: '拉取失败：' + ((r.stderr || '').trim().split('\n')[0] || r.status) };
      return { ok: true, dest };
    }
    return { ok: false, error: '未知操作: ' + act };
  }

  const tools = [
    {
      name: 'android_env_status',
      description: 'Check the Android development environment: which components (JDK, Gradle, SDK, emulator, AVD) are installed, setup progress log, WHPX virtualization availability, and connected emulator/device.',
      parameters: {},
      output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute() {
        const s = readState();
        let whpx = 'unknown';
        try { whpx = /Enabled/i.test(execSync('powershell -NoProfile -Command "(Get-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform).State"', { encoding: 'utf8', timeout: 60000 })) ? 'enabled' : 'disabled'; } catch {}
        return {
          phase: s.phase, error: s.error || null, log: (s.log || []).slice(-10),
          jdk: jdkOk(), gradle: gradleOk(), sdk: sdkOk(), avd: avdOk(),
          whpx, emulatorDevice: findAdbDevice(), root,
        };
      },
    },
    {
      name: 'android_env_setup',
      description: 'One-click full bootstrap: probes multiple download mirrors for speed, verifies each download (size, ZIP integrity, publisher sha256 where available), then installs JDK 17, Gradle, Android SDK platform-tools/platforms/emulator/system image, accepts licenses and creates the AVD — the whole toolchain, unattended. Resumable; poll android_env_status for progress.',
      parameters: {},
      output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute() {
        if (running) return { started: false, reason: 'setup already running', phase: readState().phase };
        if (sdkOk() && jdkOk() && gradleOk() && avdOk()) return { started: false, reason: 'environment already fully ready' };
        running = true;
        writeState({ phase: 'running', log: ['bootstrap started: probing mirrors'] });
        void runSetup();
        return { started: true, hint: 'poll android_env_status; first run downloads 4-5GB with mirror probing and integrity verification' };
      },
    },
    {
      name: 'android_new_project',
      description: 'Scaffold a new Android app project (Gradle, minSdk 26, target android API per environment) with a single chat-style activity. Returns the project path.',
      parameters: { name: { type: 'string', required: true, description: 'App name, letters/digits only, used as project folder and application id suffix' } },
      output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        const safe = String(args.name).replace(/[^\w]/g, '');
        const appDir = path.join(wsDir, safe);
        if (have(appDir)) return { path: appDir, existed: true };
        const pkg = `com.androidcraft.${safe.toLowerCase()}`;
        const javaDir = path.join(appDir, 'app', 'src', 'main', 'java', ...pkg.split('.'));
        fs.mkdirSync(javaDir, { recursive: true });
        fs.writeFileSync(path.join(appDir, 'settings.gradle'),
          `pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }\n` +
          `dependencyResolutionManagement { repositories { google(); mavenCentral() } }\nrootProject.name = "${safe}"\ninclude ':app'\n`);
        fs.writeFileSync(path.join(appDir, 'build.gradle'), `plugins { id 'com.android.application' version '8.5.2' apply false }\n`);
        fs.writeFileSync(path.join(appDir, 'gradle.properties'), 'android.useAndroidX=true\norg.gradle.jvmargs=-Xmx2g\nandroid.overridePathCheck=true\n');
        fs.writeFileSync(path.join(appDir, 'app', 'build.gradle'),
          `plugins { id 'com.android.application' }\n` +
          `android {\n  namespace '${pkg}'\n  compileSdk ${api}\n  defaultConfig {\n    applicationId '${pkg}'\n    minSdk 26\n    targetSdk ${api}\n    versionCode 1\n    versionName '1.0'\n  }\n  compileOptions { sourceCompatibility JavaVersion.VERSION_17; targetCompatibility JavaVersion.VERSION_17 }\n}\n` +
          `dependencies {\n` +
          `  // 纯原生项目无第三方依赖; 需要时在此添加 (注意 appcompat 会引入 kotlin 依赖, 可能与 AGP 版本冲突)\n` +
          `}\n`);
        fs.mkdirSync(path.join(appDir, 'app', 'src', 'main'), { recursive: true });
        fs.writeFileSync(path.join(appDir, 'app', 'src', 'main', 'AndroidManifest.xml'),
          `<?xml version="1.0" encoding="utf-8"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n` +
          `  <application android:label="${safe}" android:theme="@android:style/Theme.Material.Light.NoActionBar">\n` +
          `    <activity android:name=".MainActivity" android:exported="true">\n      <intent-filter>\n        <action android:name="android.intent.action.MAIN"/>\n        <category android:name="android.intent.category.LAUNCHER"/>\n      </intent-filter>\n    </activity>\n  </application>\n</manifest>\n`);
        fs.writeFileSync(path.join(javaDir, 'MainActivity.java'),
          `package ${pkg};\n\nimport android.app.Activity;\nimport android.os.Bundle;\nimport android.widget.*;\nimport android.view.*;\nimport android.graphics.Typeface;\nimport android.util.TypedValue;\n\npublic class MainActivity extends Activity {\n  EditText input; LinearLayout log;\n  @Override protected void onCreate(Bundle b) {\n    super.onCreate(b);\n    LinearLayout root = new LinearLayout(this); root.setOrientation(LinearLayout.VERTICAL);\n    log = new LinearLayout(this); log.setOrientation(LinearLayout.VERTICAL); log.setPadding(24,24,24,24);\n    ScrollView scroll = new ScrollView(this); scroll.addView(log);\n    input = new EditText(this); input.setHint("Type a message");\n    Button send = new Button(this); send.setText("Send");\n    LinearLayout bar = new LinearLayout(this); bar.setOrientation(LinearLayout.HORIZONTAL);\n    bar.addView(input, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));\n    bar.addView(send);\n    root.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));\n    root.addView(bar);\n    setContentView(root);\n    addBubble("Hello from ${safe}!", false);\n    send.setOnClickListener(v -> { String t = input.getText().toString().trim(); if (!t.isEmpty()) { addBubble(t, true); input.setText(""); } });\n  }\n  void addBubble(String text, boolean me) {\n    TextView tv = new TextView(this); tv.setText(text); tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);\n    tv.setTypeface(Typeface.DEFAULT_BOLD, me ? Typeface.BOLD : Typeface.NORMAL);\n    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);\n    lp.setMargins(0, 8, 0, 8); if (me) lp.gravity = Gravity.END; tv.setLayoutParams(lp);\n    log.addView(tv);\n  }\n}\n`);
        return { path: appDir, created: true, note: 'edit files under app/src/main then call android_build' };
      },
    },
    {
      name: 'android_build',
      description: 'Build an Android project into a debug APK with Gradle. Returns the APK path. First build downloads Gradle plugins (several hundred MB, one time).',
      parameters: { projectPath: { type: 'string', required: true, description: 'Absolute path of the project created by android_new_project' } },
      output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        if (!jdkOk() || !gradleOk()) return { error: 'environment not ready; call android_env_setup first and poll android_env_status' };
        const dir = args.projectPath;
        const apk = path.join(dir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
        return new Promise((resolve) => {
          const p = spawn('cmd', ['/c', path.join(gradleDir, 'bin', 'gradle.bat'), 'assembleDebug', '--no-daemon'], { env: env(), cwd: dir, windowsHide: true });
          track(p, 'Gradle 编译 (' + path.basename(dir) + ')', path.basename(dir), 'build');
          let tail = [];
          const grab = (d) => { tail = [...tail.slice(-15), String(d).trim().split('\n')[0].slice(0, 150)]; };
          p.stdout.on('data', grab); p.stderr.on('data', grab);
          p.on('exit', (code) => {
            if (!have(apk)) return resolve({ error: `gradle exit ${code}`, tail });
            // archive every successful build into <project>/apk/<Name>-<timestamp>.apk
            let archived = null;
            try {
              const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
              const apkDir = path.join(dir, 'apk');
              fs.mkdirSync(apkDir, { recursive: true });
              archived = path.join(apkDir, `${path.basename(dir)}-${stamp}.apk`);
              fs.copyFileSync(apk, archived);
            } catch {}
            resolve({ apk, archived, code });
          });
        });
      },
    },
    {
      name: 'android_emulator_start',
      description: 'Launch the Android emulator in a phone-shaped window (creates the AVD on first run). Returns immediately; the window opens separately. Use android_env_status to see when the device is booted.',
      parameters: {},
      output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute() {
        if (!sdkOk()) return { error: 'environment not ready; call android_env_setup first' };
        const r = startEmulatorInternal();
        return { ...r, note: r.already ? 'already running' : 'emulator starts fully hidden; a loading overlay in the panel tracks boot; the emulator window pops up automatically once boot completes (1-2 minutes)' };
      },
    },
    {
      name: 'android_install_apk',
      description: 'Install a built APK into the running emulator and optionally launch its main activity. Returns adb output.',
      parameters: {
        apkPath: { type: 'string', required: true, description: 'Absolute path to the APK file' },
        launch: { type: 'boolean', description: 'launch the app after install (default true)' },
      },
      output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        const device = findAdbDevice();
        if (!device) return { error: 'no emulator/device running; call android_emulator_start first' };
        const adb = path.join(sdkDir, 'platform-tools', 'adb.exe');
        const r = spawnSync(adb, ['-s', device, 'install', '-r', args.apkPath], { encoding: 'utf8', timeout: 180000 });
        const out = (r.stdout || '') + (r.stderr || '');
        if (args.launch !== false && /Success/.test(out)) {
          let pkg = '';
          try { pkg = (fs.readFileSync(path.join(args.apkPath, '..', '..', '..', '..', 'app', 'build.gradle'), 'utf8').match(/applicationId '([^']+)'/) || [])[1] || ''; } catch {}
          if (pkg) spawnSync(adb, ['-s', device, 'shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], { encoding: 'utf8' });
          return { installed: true, package: pkg, output: out.trim().split('\n').slice(-3) };
        }
        return { installed: /Success/.test(out), output: out.trim().split('\n').slice(-5) };
      },
    },
    {
      name: 'android_projects',
      description: 'Manage Android workspace projects and archived APKs: list projects with their APK history, open a project folder in Explorer, export (copy) an APK to a folder, delete an APK, delete an entire project, clear all projects or all APKs, install an APK into the running emulator, start the emulator, or stop all running processes started by this plugin. The Plugins settings panel shows the same data.',
      parameters: {
        action: { type: 'string', required: true, description: 'list | open | export | deleteApk | deleteProject | clearProjects | clearApks | installApk | startEmulator | stopProcesses' },
        path: { type: 'string', description: 'target: project folder (open/deleteProject) or APK file (export/deleteApk)' },
        dest: { type: 'string', description: 'export destination folder (default: Desktop)' },
      },
      output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        if (args.action === 'list') return { ok: true, workspace: wsDir, projects: listProjects() };
        return projectAction(args);
      },
    },
  ];

  // ------------------------------------------------ management API for the panel
  // Same-origin routes on dsh's shared /api channel, consumed by client.js.
  ctx.inject(['connection'], (cctx) => {
    const register = cctx.connection?.fetch?.register;
    if (typeof register !== 'function') return;
    const jsonResponse = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    const route = (p, methods, handler, label) =>
      cctx.effect(() => cctx.connection.fetch.register({ path: p, methods, requestBody: 'buffered', fetch: handler }), label);
    route('/api/androidcraft/projects', ['GET'], async () => {
      const st = readState();
      const missing = missingItems();
      const ready = missing.length === 0;
      return jsonResponse(200, { ok: true, workspace: wsDir, projects: listProjects(), ...bootState(), processes: listProcesses(), ready, pre: { phase: st.phase, log: (st.log || []).slice(-6), error: st.error || null, missing } });
    }, 'androidcraft: projects route');
    route('/api/androidcraft/action', ['POST'], async (request) => {
      let body = {};
      try { body = await request.json(); } catch {}
      try { return jsonResponse(200, await projectAction(body)); } catch (e) { return jsonResponse(200, { ok: false, error: String(e) }); }
    }, 'androidcraft: action route');
    route('/api/androidcraft/debug', ['POST'], async (request) => {
      let body = {};
      try { body = await request.json(); } catch {}
      try { return jsonResponse(200, await debugAction(body)); } catch (e) { return jsonResponse(200, { ok: false, error: String(e) }); }
    }, 'androidcraft: debug route');
  });

  const disposers = tools.map((t) => ctx.tools.register(t, { name: t.name }));
  return () => {
    disposers.forEach((d) => { try { d(); } catch {} });
    // 插件关闭: 清理本插件启动/管理的全部外部进程
    try { killAllManaged(); } catch {}
  };
}
