// AndroidCraft 设置页: 项目 / 安装包 双界面管理。
// 通过同源 /api/androidcraft/* 与 Host 半通信; 目录选择用 Client 的 uiWorkspace。
window.__ModuleLoader__.load({
  id: '@local/dsh-android-dev',
  factory: (require) => {
    const React = require('react');
    const e = React.createElement;
    const PACKAGE_NAME = '@local/dsh-android-dev';

    const card = { border: '1px solid var(--dsw-border-color, rgba(128,128,128,.35))', borderRadius: 10, padding: '12px 14px', marginBottom: 10 };
    const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
    const btn = { cursor: 'pointer', border: '1px solid var(--dsw-border-color, rgba(128,128,128,.4))', borderRadius: 6, background: 'transparent', color: 'inherit', padding: '4px 11px', fontSize: 12 };
    const btnDanger = { ...btn, color: 'var(--dsw-color-danger, #e55)' };
    const btnPrimary = { ...btn, background: 'var(--dsw-color-accent, #4a7dff)', borderColor: 'transparent', color: '#fff' };
    const muted = { color: 'var(--dsw-color-text-secondary, rgba(128,128,128,.9))', fontSize: 12 };
    const mono = { fontFamily: 'ui-monospace, monospace', fontSize: 12, wordBreak: 'break-all' };
    const tabs = { display: 'flex', gap: 6, marginBottom: 12, borderBottom: '1px solid var(--dsw-border-color, rgba(128,128,128,.3))' };
    const tabBtn = (active) => ({ ...btn, border: 'none', borderBottom: active ? '2px solid var(--dsw-color-accent, #4a7dff)' : '2px solid transparent', borderRadius: 0, fontWeight: active ? 600 : 400 });

    function fmtSize(n) { if (n > 1048576) return (n / 1048576).toFixed(1) + ' MB'; if (n > 1024) return (n / 1024).toFixed(0) + ' KB'; return n + ' B'; }
    function fmtTime(ms) { try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return ''; } }

    // 右键菜单: 在鼠标位置渲染, 点空白处关闭
    function ContextMenu({ items, x, y, onClose }) {
      React.useEffect(() => {
        const close = () => onClose();
        window.addEventListener('click', close);
        window.addEventListener('contextmenu', close);
        return () => { window.removeEventListener('click', close); window.removeEventListener('contextmenu', close); };
      }, [onClose]);
      const style = { position: 'fixed', left: x, top: y, zIndex: 99999, minWidth: 150,
        background: 'var(--dsw-menu-bg, var(--dsw-bg-elevated, #252526))', color: 'inherit',
        border: '1px solid var(--dsw-border-color, rgba(128,128,128,.4))', borderRadius: 8,
        boxShadow: '0 6px 20px rgba(0,0,0,.35)', padding: 4 };
      const item = { display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer', border: 'none',
        background: 'transparent', color: 'inherit', padding: '8px 12px', borderRadius: 5, fontSize: 13 };
      return e('div', { style, onClick: (ev) => ev.stopPropagation() },
        items.map((it, i) => e('button', {
          key: i, style: { ...item, color: it.danger ? 'var(--dsw-color-danger, #e55)' : 'inherit' },
          onClick: () => { onClose(); it.run(); },
        }, it.label)));
    }

    function AndroidPanel(props) {
      const ctx = props.ctx;
      const [tab, setTab] = React.useState('projects'); // projects | apks | procs | files
      const [procOpen, setProcOpen] = React.useState({}); // 运行中标签页: 展开的分组
      const [data, setData] = React.useState(null);
      const [err, setErr] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [msg, setMsg] = React.useState('');
      const [menu, setMenu] = React.useState(null); // { items, x, y }
      const [confirm, setConfirm] = React.useState(null); // { text, run }
      const [boot, setBoot] = React.useState(null); // 模拟器启动加载窗 { since, done, device, booted }
      const [now, setNow] = React.useState(Date.now());

      const load = React.useCallback(async () => {
        setBusy(true);
        try {
          const r = await fetch('api/androidcraft/projects', { cache: 'no-store', credentials: 'same-origin' });
          const d = await r.json();
          if (d.ok) { setData(d); setErr(''); } else setErr(d.error || '读取失败');
        } catch (ex) { setErr('无法连接到 AndroidCraft 后端：' + ex); }
        finally { setBusy(false); }
      }, []);
      React.useEffect(() => { load(); }, [load]);

      // 静默定时刷新: 模拟器被关掉/启动后, 面板状态自动跟着变, 不用手动点刷新。
      // 不走 load() (避免每 4 秒闪一次"加载中"并禁用按钮)。
      const loadSilent = React.useCallback(async () => {
        try {
          const r = await fetch('api/androidcraft/projects', { cache: 'no-store', credentials: 'same-origin' });
          const d = await r.json();
          if (d.ok) { setData(d); setErr(''); }
        } catch {}
      }, []);
      React.useEffect(() => {
        const t = setInterval(loadSilent, 4000);
        const onVis = () => { if (!document.hidden) loadSilent(); };
        document.addEventListener('visibilitychange', onVis);
        return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
      }, [loadSilent]);

      // ---- 手机文件 (adb 直连: 列出 / 拉取到桌面) ----
      const [ph, setPh] = React.useState(null); // { path, files }
      const [phPath, setPhPath] = React.useState('/sdcard/Download');

      const phoneList = React.useCallback(async (p) => {
        const target = typeof p === 'string' ? p : phPath;
        try {
          const r = await fetch('api/androidcraft/action', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
            body: JSON.stringify({ action: 'phoneList', path: target }),
          });
          const d = await r.json();
          if (d.ok) { setPh(d); setPhPath(d.path); }
          else { setMsg('读取手机目录失败：' + (d.error || '')); setPh({ path: target, files: [] }); }
        } catch (ex2) { setMsg('读取手机目录失败：' + ex2); }
      }, [phPath]);

      const phonePull = async (name) => {
        await act({ action: 'phonePull', path: phPath, name: name || '' },
          name ? '已拉到桌面: ' + name : '已把整个文件夹拉到桌面');
      };

      // 手机文件自动同步: 模拟器一开机就拉一次列表; 「手机文件」标签打开时每 5 秒刷新
      const phPathRef = React.useRef(phPath);
      phPathRef.current = phPath;
      const phAuto = React.useCallback(() => { phoneList(phPathRef.current); }, [phoneList]);
      const sawDevice = React.useRef(undefined);
      React.useEffect(() => {
        const dev = data?.device || null;
        // 面板打开时设备已在跑, 或从未运行变为运行 -> 立刻同步一次下载目录
        if (dev && (sawDevice.current === undefined || sawDevice.current === null)) phAuto();
        sawDevice.current = dev;
      }, [data?.device, phAuto]);
      React.useEffect(() => {
        if (tab !== 'files' || !data?.device) return undefined;
        phAuto();
        const t = setInterval(phAuto, 5000);
        return () => clearInterval(t);
      }, [tab, data?.device, phAuto]);

      // 启动加载窗：每 3 秒轮询一次，设备 boot 完成后自动收窗
      React.useEffect(() => {
        if (!boot || boot.done) return undefined;
        let stop = false;
        const poll = setInterval(async () => {
          try {
            const r = await fetch('api/androidcraft/projects', { cache: 'no-store', credentials: 'same-origin' });
            const d = await r.json();
            if (!stop && d.ok) {
              // 记录设备是否已被 adb 识别 / 是否 boot 完成, 驱动进度条
              setBoot((b) => (b ? { ...b, device: d.device || null, booted: !!d.booted } : b));
              if (d.device && (d.booted || (Date.now() - boot.since > 120000))) {
                // booted 正常判定；老版后端没有 booted 字段时，设备在线超过 2 分钟也放行
                setBoot((b) => (b ? { ...b, done: true, booted: true } : b));
                setTimeout(() => setBoot(null), 1600);
              }
            }
          } catch {}
        }, 3000);
        const tick = setInterval(() => setNow(Date.now()), 1000);
        return () => { stop = true; clearInterval(poll); clearInterval(tick); };
      }, [boot && boot.done]);

      const act = async (body, okText) => {
        setBusy(true); setMsg('');
        try {
          const r = await fetch('api/androidcraft/action', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
            body: JSON.stringify(body),
          });
          const d = await r.json();
          setMsg(d.ok
            ? (okText || '完成') + (d.dest ? '：' + d.dest : d.count !== undefined ? '：' + d.count + ' 项' : d.killed ? '：' + d.killed.join('、') : '')
            : '失败：' + (d.error || '未知错误'));
        } catch (ex) { setMsg('失败：' + ex); }
        finally { await load(); }
      };

      // 选择目标文件夹并复制 APK (Client 的目录选择对话框)
      const copyApk = async (apk) => {
        // 弹原生 Windows 文件夹选择窗口 (winhelper), 用户选完由插件复制过去
        await act({ action: 'export', apk: apk.path }, '已复制到所选文件夹');
      };

      const ask = (text, run) => setConfirm({ text, run });
      const doConfirm = () => { const c = confirm; setConfirm(null); if (c) c.run(); };

      const openMenu = (ev, items) => { ev.preventDefault(); ev.stopPropagation(); setMenu({ items, x: ev.clientX, y: ev.clientY }); };

      if (props && props.view === 'summary') {
        return e('span', { style: muted }, '项目与安装包管理：启动模拟器、右键操作、复制到文件夹、安装到虚拟机');
      }

      // ---- 预配置页: 环境没装好时显示, 一键下载配置全部工具链, 完成后提示重启 ----
      const [preconfigStarted, setPreconfigStarted] = React.useState(false);
      const prePhase = data?.pre?.phase || 'idle';
      React.useEffect(() => {
        if (data?.ready !== false || prePhase !== 'running') return undefined;
        const t = setInterval(loadSilent, 2000);
        return () => clearInterval(t);
      }, [data?.ready, prePhase, loadSilent]);
      if (data && data.ready === false) {
        const logText = (data.pre?.log || []).join('\n');
        const lastLine = (data.pre?.log || [])[data.pre.log.length - 1] || '';
        // 进度估算: 按日志里已出现的关键步骤推算百分比
        let pct = 2;
        if (/extract JDK|JDK/i.test(logText)) pct = 20;
        if (/extract Gradle/i.test(logText)) pct = 38;
        if (/command-line tools/i.test(logText)) pct = 52;
        if (/licenses|platform-tools|sdkmanager/i.test(logText)) pct = 55;
        if (/create AVD/i.test(logText)) pct = 92;
        if (prePhase === 'ready' || data.ready) pct = 100;
        if (prePhase === 'error') pct = 100;
        const done = prePhase === 'ready';       // 只在后端真的是 ready 时才算完成
        const failed = prePhase === 'error';
        const running = prePhase === 'running' || preconfigStarted; // 点过按钮就算在跑, 显示进度条
        const showingProgress = running && !failed;
        const showingDone = done && !failed;
        return e('div', { style: { paddingTop: 4 } },
          e('div', { style: { ...card, maxWidth: 560 } },
            e('div', { style: { fontWeight: 600, fontSize: 15, marginBottom: 6 } }, 'AndroidCraft 预配置'),
            e('div', { style: { ...muted, marginBottom: 12 } },
              '首次使用需要下载并配置 AndroidCraft 环境（JDK 17、Gradle、Android SDK、模拟器镜像，约 4-5GB，一次性）。全部下载到插件自己的文件夹里。'),
            !showingDone && !failed && !showingProgress && e('button', { style: btnPrimary, onClick: () => { setPreconfigStarted(true); act({ action: 'preconfig' }, '预配置已开始'); } }, '预配置'),
            showingProgress && e('div', null,
              e('div', { style: { height: 8, borderRadius: 4, background: 'var(--dsw-border-color, rgba(128,128,128,.25))', overflow: 'hidden', marginBottom: 8 } },
                e('div', { style: { height: '100%', width: pct + '%', background: 'var(--dsw-color-accent, #4a7dff)', transition: 'width 1s' } })),
              e('div', { style: { ...muted, marginBottom: 4 } }, '正在配置… ' + pct + '%'),
            ),
            showingDone && e('div', null,
              e('div', { style: { color: 'var(--dsw-color-success, #3c3)', fontWeight: 600, marginBottom: 6 } }, '✓ 配置完成'),
              e('div', { style: { ...muted } }, '请重启 DSH（关掉再打开即可），重启后插件即可正常使用。'),
            ),
            failed && e('div', null,
              e('div', { style: { color: 'var(--dsw-color-danger, #e55)', fontWeight: 600, marginBottom: 6 } }, '✗ 配置失败'),
              (data.pre?.missing || []).length > 0 && e('div', { style: { ...muted, marginBottom: 6 } },
                '缺失项：' + data.pre.missing.join('、')),
              e('div', { style: { ...muted, marginBottom: 8 } }, String(data.pre?.error || '未知错误').slice(-300)),
              e('button', { style: btnPrimary, onClick: () => { setPreconfigStarted(true); act({ action: 'preconfig' }, '预配置已重新开始'); } }, '重新配置'),
            ),
            (showingProgress || failed) && e('div', { style: { ...mono, ...muted, marginTop: 8, whiteSpace: 'pre-wrap', maxHeight: 140, overflowY: 'auto' } }, lastLine),
          ),
        );
      }

      const projects = data?.projects || [];
      const apks = [];
      for (const p of projects) for (const a of (p.apks || [])) apks.push({ ...a, project: p.name });

      return e('div', { style: { paddingTop: 4, position: 'relative' } },
        // 顶部操作条
        e('div', { style: { ...row, marginBottom: 10 } },
          e('button', { style: btnPrimary, disabled: busy, onClick: load }, busy ? '加载中…' : '刷新'),
          data && data.device
            ? e('button', { style: { ...btn, background: 'var(--dsw-color-success, #3a3)', borderColor: 'transparent', color: '#fff', cursor: 'default' }, disabled: true }, '运行中')
            : e('button', { style: btnPrimary, disabled: busy, onClick: () => { act({ action: 'startEmulator' }, '模拟器已启动'); setBoot({ since: Date.now(), done: false }); } }, '▶ 启动模拟器'),
        ),
        e('div', { style: { ...muted, marginBottom: 10 } }, '工作区：' + (data?.workspace || '…')),
        err && e('div', { style: { color: 'var(--dsw-color-danger, #e55)', marginBottom: 8 } }, err),
        msg && e('div', { style: { color: 'var(--dsw-color-text-secondary, inherit)', marginBottom: 8, fontSize: 12 } }, msg),

        // 双标签
        e('div', { style: tabs },
          e('button', { style: tabBtn(tab === 'projects'), onClick: () => setTab('projects') }, '项目 (' + projects.length + ')'),
          e('button', { style: tabBtn(tab === 'apks'), onClick: () => setTab('apks') }, '安装包 (' + apks.length + ')'),
          e('button', { style: tabBtn(tab === 'procs'), onClick: () => setTab('procs') }, '运行中 (' + ((data?.processes || []).length) + ')'),
          e('button', { style: tabBtn(tab === 'files'), onClick: () => { setTab('files'); if (data?.device) phoneList(); } }, '手机文件 (' + ((ph?.files || []).length) + ')'),
        ),

        tab === 'projects' ? e('div', null,
          e('div', { style: { ...row, marginBottom: 8 } },
            projects.length >= 2 && e('button', { style: btnDanger, disabled: busy, onClick: () => ask('确定清空所有项目？此操作不可恢复。', () => act({ action: 'clearProjects' }, '项目已清空')) }, '清空所有项目'),
            e('span', { style: muted }, '右键打开或删除'),
          ),
          projects.map((p) => e('div', { key: p.path, style: card,
            onContextMenu: (ev) => openMenu(ev, [
              { label: '打开文件夹', run: () => act({ action: 'open', path: p.path }, '已打开文件夹') },
              { label: '删除此项目', danger: true, run: () => ask('确定删除项目「' + p.name + '」？此操作不可恢复。', () => act({ action: 'deleteProject', path: p.path }, '已删除项目')) },
            ]),
          },
            e('div', { style: row },
              e('strong', null, p.name),
              e('span', { style: muted }, (p.apks || []).length + ' 个安装包'),
              e('button', { style: btn, onClick: () => act({ action: 'open', path: p.path }, '已打开文件夹') }, '打开文件夹'),
            ),
            e('div', { style: { ...mono, ...muted, marginTop: 4 } }, p.path),
          )),
        ) : tab === 'apks' ? e('div', null,
          e('div', { style: { ...row, marginBottom: 8 } },
            apks.length >= 2 && e('button', { style: btnDanger, disabled: busy, onClick: () => ask('确定清空所有安装包？此操作不可恢复。', () => act({ action: 'clearApks' }, '安装包已清空')) }, '清空所有安装包'),
            e('span', { style: muted }, '右键打开或删除'),
          ),
          apks.map((a) => e('div', { key: a.path, style: card,
            onContextMenu: (ev) => openMenu(ev, [
              { label: '复制到文件夹…', run: () => copyApk(a) },
              { label: '安装到虚拟机', run: () => act({ action: 'installApk', apk: a.path }, '安装完成') },
              { label: '删除此安装包', danger: true, run: () => ask('确定删除安装包「' + a.file + '」？', () => act({ action: 'deleteApk', path: a.path }, '已删除安装包')) },
            ]),
          },
            e('div', { style: row },
              e('strong', null, a.file),
              e('span', { style: muted }, a.project + ' · ' + fmtSize(a.size) + ' · ' + fmtTime(a.mtime)),
            ),
            e('div', { style: { ...row, marginTop: 6 } },
              e('button', { style: btn, onClick: () => copyApk(a) }, '复制到文件夹…'),
              e('button', { style: btnPrimary, onClick: () => act({ action: 'installApk', apk: a.path }, '安装完成') }, '安装到虚拟机'),
              e('button', { style: btnDanger, onClick: () => ask('确定删除安装包「' + a.file + '」？', () => act({ action: 'deleteApk', path: a.path }, '已删除安装包')) }, '删除'),
            ),
            e('div', { style: { ...mono, ...muted, marginTop: 4 } }, a.path),
          )),
        ) : tab === 'procs' ? e('div', null,
          // ---- 运行中: 插件启动的进程, 按项目分组, 可单独/整组/全部关闭 ----
          (() => {
            const procs = data?.processes || [];
            const groups = [];
            for (const p of procs) {
              let g = groups.find((x) => x.name === (p.group || p.label));
              if (!g) { g = { name: p.group || p.label, items: [] }; groups.push(g); }
              g.items.push(p);
            }
            return e('div', null,
              groups.map((g) => e('div', { key: g.name, style: card },
                e('div', { style: row },
                  e('strong', { style: { cursor: 'pointer' },
                    onClick: () => setProcOpen((o) => ({ ...o, [g.name]: !o[g.name] })) },
                    (procOpen[g.name] ? '▾ ' : '▸ ') + g.name),
                  e('span', { style: muted }, g.items.length + ' 个进程'),
                  e('span', { style: { marginLeft: 'auto' } },
                    e('button', { style: btnDanger, disabled: busy,
                      onClick: () => ask('确定关闭「' + g.name + '」的全部 ' + g.items.length + ' 个进程？',
                        () => act({ action: 'killGroup', group: g.name }, '已关闭')) }, '关闭此项目'),
                  ),
                ),
                procOpen[g.name] && g.items.map((p) => e('div', { key: p.pid,
                  style: { ...row, borderTop: '1px dashed var(--dsw-border-color, rgba(128,128,128,.25))', paddingTop: 6, marginTop: 6 } },
                  e('span', { style: mono }, '#' + p.pid),
                  e('span', null, p.label),
                  e('span', { style: { marginLeft: 'auto' } },
                    e('button', { style: btnDanger, disabled: busy,
                      onClick: () => act({ action: 'killPid', pid: p.pid }, '已关闭') }, '关闭'),
                  ),
                )),
              )),
              groups.length >= 2 && e('div', { style: row },
                e('button', { style: btnDanger, disabled: busy,
                  onClick: () => ask('确定关闭所有相关程序（模拟器、编译等）？',
                    () => act({ action: 'stopProcesses' }, '相关程序已关闭')) }, '全部关闭'),
              ),
            );
          })(),
        ) : e('div', null,
          // ---- 手机文件: adb 直连, 不经任何交换区 ----
          e('div', { style: { ...row, marginBottom: 8 } },
            e('span', { style: muted }, '手机目录：'),
            e('input', { value: phPath, onChange: (ev) => setPhPath(ev.target.value),
              onKeyDown: (ev) => { if (ev.key === 'Enter') phoneList(phPath); },
              style: { ...mono, flex: 1, minWidth: 220, border: '1px solid var(--dsw-border-color, rgba(128,128,128,.4))', borderRadius: 6, background: 'transparent', color: 'inherit', padding: '4px 8px' } }),
            e('button', { style: btn, disabled: busy || !data?.device, onClick: () => phoneList(phPath) }, '打开'),
            e('span', { style: muted }, data?.device ? '' : '模拟器运行时才会显示'),
          ),
          !(ph?.files || []).length && data?.device && e('div', { style: muted }, '手机这个文件夹现在是空的。'),
          (ph?.files || []).map((f) => e('div', { key: f.name, style: card,
            onContextMenu: (ev) => openMenu(ev, [
              f.dir
                ? { label: '进入此文件夹', run: () => phoneList((ph.path.replace(/\/$/, '') + '/' + f.name)) }
                : { label: '拉到桌面', run: () => phonePull(f.name) },
            ]),
          },
            e('div', { style: row },
              e('strong', { style: { cursor: 'pointer', color: f.dir ? 'var(--dsw-color-accent, #4a7dff)' : 'inherit' },
                onClick: () => f.dir && phoneList((ph.path.replace(/\/$/, '') + '/' + f.name)) },
                (f.dir ? '📁 ' : '📄 ') + f.name),
              e('span', { style: muted }, f.dir ? '文件夹' : fmtSize(f.size)),
              e('span', { style: { marginLeft: 'auto' } },
                f.dir
                  ? e('button', { style: btn, disabled: busy, onClick: () => phoneList((ph.path.replace(/\/$/, '') + '/' + f.name)) }, '进入')
                  : e('button', { style: btnPrimary, disabled: busy, onClick: () => phonePull(f.name) }, '⇐ 拉到桌面'),
              ),
            ),
          )),
        ),

        // 模拟器启动加载窗: 进度条 + 阶段提示, boot 完成自动关闭
        boot && !boot.done && e(React.Fragment, null,
          (() => {
            const waited = Math.max(0, (now - boot.since) / 1000);
            // 进度: 时间平滑增长到 60%; adb 识别到设备 -> 70%; 系统 boot 完成 -> 95%
            let pct = Math.min(60, Math.round(waited / 90 * 60));
            if (boot.device) pct = Math.max(pct, 70);
            if (boot.booted) pct = 95;
            const stage = boot.booted ? '系统正在加载桌面…' : boot.device ? '已识别设备，正在启动系统…' : waited < 8 ? '正在打开模拟器窗口…' : '正在启动系统（冷启动约 1~2 分钟）…';
            return e('div', { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100000 } },
              e('div', { style: { background: 'var(--dsw-bg-elevated, #252526)', border: '1px solid var(--dsw-border-color, rgba(128,128,128,.4))', borderRadius: 12, padding: '28px 34px', width: 360, textAlign: 'center', boxShadow: '0 8px 30px rgba(0,0,0,.4)' } },
                e('div', { style: { fontWeight: 600, marginBottom: 6 } }, '正在启动模拟器…'),
                e('div', { style: { ...muted, marginBottom: 12 } }, stage),
                e('div', { style: { height: 10, borderRadius: 5, background: 'var(--dsw-border-color, rgba(128,128,128,.25))', overflow: 'hidden' } },
                  e('div', { style: { height: '100%', width: pct + '%', background: 'var(--dsw-color-accent, #4a7dff)', transition: 'width 1s ease' } }),
                ),
                e('div', { style: { ...muted, marginTop: 8, fontVariantNumeric: 'tabular-nums' } }, pct + '%　·　已等待 ' + Math.round(waited) + ' 秒'),
                e('button', { style: { ...btn, marginTop: 16 }, onClick: () => setBoot(null) }, '后台等待（关闭此窗）'),
              ),
            );
          })(),
        ),

        menu && e(ContextMenu, { items: menu.items, x: menu.x, y: menu.y, onClose: () => setMenu(null) }),
        confirm && e('div', { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100000 },
          onClick: () => setConfirm(null) },
          e('div', { style: { background: 'var(--dsw-bg-elevated, #252526)', border: '1px solid var(--dsw-border-color, rgba(128,128,128,.4))', borderRadius: 10, padding: 20, maxWidth: 380 }, onClick: (ev) => ev.stopPropagation() },
            e('div', { style: { marginBottom: 16 } }, confirm.text),
            e('div', { style: { ...row, justifyContent: 'flex-end' } },
              e('button', { style: btn, onClick: () => setConfirm(null) }, '取消'),
              e('button', { style: btnDanger, onClick: doConfirm }, '确定'),
            ),
          ),
        ),
      );
    }

    // 设置页左侧栏条目: settings.section slot (其它可见插件都用这个)
    function apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'androidcraft',
        order: 68,
        label: () => 'AndroidCraft',
      }, () => e(AndroidPanel, { ctx })));
    }
    return { inject: ['slots'], apply };
  },
});
