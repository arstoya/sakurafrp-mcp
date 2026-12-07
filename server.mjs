#!/usr/bin/env node
/**
 * sakurafrp MCP server —— 本机 SakuraFrp 启动器的全部操作面
 *
 * 传输：stdio（换行分隔 JSON-RPC）
 * 依赖：零外部依赖，仅 Node 内置模块
 *
 * 写操作实现路线（实测结论，见 README）：
 *   - 云端 api.natfrp.com/v4 只有读端点，start/stop 全部 404
 *   - frpc.exe 是樱花定制版，拒绝独立运行（打印版权头后退出）
 *   - 本地 \\.\pipe\SakuraFrpService3 是 gRPC/HTTP2，service 名 /NatfrpService/<Method>，
 *     ReloadTunnels / UpdateConfig 可用但消息结构未公开
 *   - 因此启停隧道 = 改 config.json 的 auto_start_tunnels + 重启 Windows 服务（已验证生效）
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, copyFileSync, renameSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const pexec = promisify(execFile);

const CONFIG_PATH = process.env.SAKURA_CONFIG || 'C:\\ProgramData\\SakuraFrpService\\config.json';const LOG_DIR = process.env.SAKURA_LOG_DIR || 'C:\\ProgramData\\SakuraFrpService\\Logs';
const SERVICE_NAME = process.env.SAKURA_SERVICE || 'SakuraFrpService';
const API_BASE = process.env.SAKURA_API_BASE || 'https://api.natfrp.com/v4';
const HTTP_TIMEOUT_MS = Number(process.env.SAKURA_HTTP_TIMEOUT || 15000);

/**
 * 写操作保险：config.json 是服务的真实输入，测试/临时脚本一旦误写就是真实事故。
 * 这个函数只检查「是不是在跑测试」，不做路径判断 —— 路径本身是对的，
 * 错的是调用者在测试里忘了设 SAKURA_CONFIG。
 */
function assertNotAccidentalTestWrite() {
  const looksLikeTest =
    process.env.NODE_TEST_CONTEXT !== undefined ||
    process.env.SAKURA_TEST_NO_RESTART === '1' ||
    (process.argv[1] || '').includes('.test.mjs');
  if (!looksLikeTest) return;
  const isTemp = CONFIG_PATH.includes('sf-test-')
    || CONFIG_PATH.includes('sf-rel-')
    || CONFIG_PATH.includes('Temp')
    || CONFIG_PATH.includes('tmp');
  if (!isTemp) {
    throw new Error(
      `拒绝在测试环境下写入非临时路径的 config: ${CONFIG_PATH}。` +
        `测试必须通过 SAKURA_CONFIG 指向临时目录。`,
    );
  }
}
const SERVER_VERSION = '1.0.4';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ────────────────────────── 配置与凭证 ────────────────────────── */

function readConfig() {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`配置文件不存在: ${CONFIG_PATH}（用环境变量 SAKURA_CONFIG 指定实际路径）`);
  }
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
}

function getToken() {
  const t = readConfig().token;
  if (!t) throw new Error(`配置里没有 token 字段: ${CONFIG_PATH}`);
  return t;
}

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
  );
}

let _backupSeq = 0;

/**
 * 门禁：改配置前先备份，返回备份绝对路径。
 * 文件名带毫秒 + 进程内序号，避免同一秒内的并发写互相覆盖。
 */
function backupConfig() {
  const bakDir = join(dirname(CONFIG_PATH), 'mcp-backups');
  mkdirSync(bakDir, { recursive: true });
  let target = join(bakDir, `config.${ts()}.json`);
  for (let i = 0; existsSync(target) && i < 100; i++) {
    target = join(bakDir, `config.${ts()}-${++_backupSeq}.json`);
  }
  copyFileSync(CONFIG_PATH, target);
  return target;
}

/**
 * 原子写 config.json。
 *
 * config.json 是系统服务的输入：写一半崩掉就是半截 JSON，SakuraFrpService
 * 下次启动解析失败，所有隧道全挂。所以先写同目录的 .tmp 再 rename ——
 * Windows 上同卷同目录的 rename 是原子的。
 *
 * 缩进沿用原文件：若原来是 2 空格，改回 1 会让每次 diff 都变成全文变化。
 */
function writeConfig(obj) {
  assertNotAccidentalTestWrite();
  const tmp = `${CONFIG_PATH}.tmp`;
  let indent = 1;
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    const m = raw.match(/^\{\s*\n(\s+)"/);
    if (m) indent = m[1].length;
  } catch { /* 读不到就用默认 */ }
  writeFileSync(tmp, JSON.stringify(obj, null, indent), 'utf8');
  renameSync(tmp, CONFIG_PATH);
}

/* ────────────────────────── 云端 API ────────────────────────── */

async function apiRequest(method, pathAndQuery, body) {
  const token = getToken();
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = `${API_BASE}${pathAndQuery}${sep}token=${encodeURIComponent(token)}`;
  const init = {
    method,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'dsh-sakurafrp-mcp/1.0',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new Error(`请求 ${method} ${API_BASE}${pathAndQuery} 失败: ${e.message}`);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`API 返回 HTTP ${res.status} ${res.statusText}: ${pathAndQuery} — ${text.slice(0, 300)}`);
  }
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`API 返回非 JSON（前 200 字）: ${text.slice(0, 200)}`);
  }
  // 云端业务错误也用 200 包着 code/msg
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.code && parsed.code >= 400) {
    throw new Error(`云端拒绝 (code=${parsed.code}): ${parsed.msg || '(无消息)'}`);
  }
  return parsed;
}

const apiGet = (p) => apiRequest('GET', p);
const apiPost = (p, body) => apiRequest('POST', p, body);

/* ────────────────────────── 本地探测 ────────────────────────── */

async function sh(cmd, args, timeout = 20000) {
  try {
    const { stdout, stderr } = await pexec(cmd, args, {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      encoding: 'utf8',
    });
    return { ok: true, out: stdout || '', err: stderr || '' };
  } catch (e) {
    return { ok: false, out: e.stdout || '', err: e.stderr || e.message };
  }
}

async function listProcesses() {
  const r = await sh('tasklist', ['/FO', 'CSV', '/NH']);
  const names = ['SakuraFrpService.exe', 'SakuraLauncher.exe', 'frpc.exe'];
  const result = {};
  for (const n of names) result[n] = [];
  if (!r.ok) return { error: r.err || 'tasklist 执行失败', processes: result };
  for (const line of r.out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split('","').map((c) => c.replace(/^"|"$/g, '').trim());
    if (cols.length < 2) continue;
    const [image, pid] = cols;
    if (!names.includes(image)) continue;
    result[image].push({ pid: Number(pid), memKB: Number((cols[4] || '0').replace(/[^\d]/g, '')) });
  }
  return { processes: result };
}

async function listEstablished(pid) {
  if (!pid) return [];
  const r = await sh('netstat', ['-ano']);
  if (!r.ok) return [];
  const out = [];
  for (const line of r.out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    if (parts[0] !== 'TCP') continue;
    if (Number(parts[4]) !== pid) continue;
    if (parts[3] !== 'ESTABLISHED') continue;
    out.push({ local: parts[1], remote: parts[2], state: parts[3] });
  }
  return out;
}

/**
 * 探测本地端口。
 * 隧道 local_port 既可能是明文 HTTP（如 28092→8096），也可能是自签 HTTPS（如 28920→8920），
 * 所以先按 http 探，失败再按 https 探（放宽证书校验，自签证书不应导致误报不可达）。
 */
async function probeEndpoint(host, port, timeoutMs = 3000) {
  const http = await probeHttp(`http://${host}:${port}/`, timeoutMs);
  if (http.ok) return { ...http, scheme: 'http' };
  const https = await probeHttps(`https://${host}:${port}/`, timeoutMs);
  if (https.ok) return { ...https, scheme: 'https', httpError: http.error };
  return { ...http, scheme: null, httpsError: https.error };
}

async function probeHttps(url, timeoutMs = 3000) {
  // Node 内置 fetch 不支持按请求关闭证书校验，改用 https 模块（自签证书场景）
  const started = Date.now();
  const { request } = await import('node:https');
  return await new Promise((resolve) => {
    let settled = false;
    let hardKill = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (hardKill) clearTimeout(hardKill);
      resolve(v);
    };
    let req;
    try {
      req = request(url, {
        method: 'GET',
        timeout: timeoutMs,
        rejectUnauthorized: false,
        // 关掉 keep-alive：串行探测多条隧道时，默认 agent 会把 socket 留 5 秒
        agent: false,
        headers: { 'User-Agent': 'dsh-sakurafrp-mcp/1.0' },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < 65536) body += c; });
        res.on('end', () => {
          const m = body.match(/<title>([^<]*)<\/title>/i);
          done({
            ok: true,
            status: res.statusCode,
            ms: Date.now() - started,
            server: res.headers.server || null,
            title: m ? m[1].trim() : null,
          });
        });
        // 关键：IncomingMessage 的 'error' 没有监听器时是未捕获异常，
        // 会直接杀掉整个 MCP 进程（frpc 端断开、自签 TLS 被截断都很常见）
        res.on('error', (e) => done({ ok: false, error: e.message, ms: Date.now() - started }));
        res.on('aborted', () => done({ ok: false, error: 'aborted', ms: Date.now() - started }));
      });
    } catch (e) {
      done({ ok: false, error: e.message, ms: Date.now() - started });
      return;
    }
    // req 的 timeout 事件不一定在所有场景触发（连接建立了但响应头迟迟不来），
    // 再加一条硬超时兜底，保证 Promise 一定会 settle
    hardKill = setTimeout(() => {
      try { req.destroy(new Error(`hard timeout after ${timeoutMs}ms`)); } catch { /* ignore */ }
      done({ ok: false, error: `hard timeout after ${timeoutMs}ms`, ms: Date.now() - started });
    }, timeoutMs + 1000);
    if (typeof hardKill.unref === 'function') hardKill.unref();
    req.on('timeout', () => { try { req.destroy(new Error(`timeout after ${timeoutMs}ms`)); } catch { /* ignore */ } });
    req.on('error', (e) => done({ ok: false, error: e.message, ms: Date.now() - started }));
    req.end();
  });
}

async function probeHttp(url, timeoutMs = 4000) {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
      headers: { 'User-Agent': 'dsh-sakurafrp-mcp/1.0' },
    });
    const ms = Date.now() - started;
    let title = null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/html')) {
      const body = await res.text().catch(() => '');
      const m = body.match(/<title>([^<]*)<\/title>/i);
      if (m) title = m[1].trim();
    }
    return { ok: true, status: res.status, ms, server: res.headers.get('server') || null, title };
  } catch (e) {
    return { ok: false, error: e.message, ms: Date.now() - started };
  }
}

/* ────────────────────────── 服务控制（写） ────────────────────────── */

/**
 * 找一个可用的 PowerShell。
 * 优先级：PowerShell 7 绝对路径 → PATH 里的 pwsh → 系统自带 powershell.exe。
 * 结果缓存，避免每次调用都去碰文件系统。
 */
let _pwshCache = null;
function pwshExe() {
  if (_pwshCache) return _pwshCache;
  const candidates = [
    process.env.SAKURA_PWSH,
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
    'pwsh.exe',
    'powershell.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    // 绝对路径检查存在性；裸命令名交给 PATH 解析
    if (!c.includes('\\') && !c.includes('/')) {
      _pwshCache = c;
      return c;
    }
    try {
      if (existsSync(c)) {
        _pwshCache = c;
        return c;
      }
    } catch { /* 权限等问题，继续试下一个 */ }
  }
  throw new Error(
    '找不到 PowerShell。已尝试: ' +
      candidates.join(', ') +
      '。可用环境变量 SAKURA_PWSH 显式指定路径。',
  );
}

async function serviceStatus() {
  let exe;
  try {
    exe = pwshExe();
  } catch (e) {
    return { ok: false, status: null, error: e.message };
  }
  const r = await sh(exe, [
    '-NoProfile', '-NonInteractive', '-Command',
    `(Get-Service -Name '${SERVICE_NAME}' -ErrorAction Stop).Status.ToString()`,
  ], 25000);
  if (!r.ok) return { ok: false, status: null, error: (r.err || r.out || '').trim() };
  return { ok: true, status: r.out.trim() };
}

async function restartService() {
  // 测试钩子：SAKURA_TEST_NO_RESTART=1 时直接返回成功。用来验证「config 怎么写、
  // 回滚是否到位」这条路径，而不去真正调 Restart-Service。
  // 注意不要用 SAKURA_SERVICE='' 来判定 —— 那个值会回退到默认服务名。
  if (process.env.SAKURA_TEST_NO_RESTART === '1') {
    return {
      ok: true,
      simulated: true,
      statusBefore: 'Simulated',
      statusAfter: 'Simulated',
      settled: null,
      waited: false,
      reason: 'test-hook',
    };
  }
  const before = await serviceStatus();

  let exe;
  try {
    exe = pwshExe();
  } catch (e) {
    return { ok: false, error: e.message, statusBefore: before.status };
  }

  const r = await sh(exe, [
    '-NoProfile', '-NonInteractive', '-Command',
    `Restart-Service -Name '${SERVICE_NAME}' -Force -ErrorAction Stop; Start-Sleep -Milliseconds 300; (Get-Service -Name '${SERVICE_NAME}').Status.ToString()`,
  ], 120000);
  if (!r.ok) {
    return {
      ok: false,
      error: (r.err || r.out || 'Restart-Service 失败').trim(),
      hint: '服务控制需要权限；本会话若为非提升令牌，请以管理员身份重启服务，或改用启动器界面操作。',
      statusBefore: before.status,
    };
  }
  // 等隧道重新连上。没有 token 或没有自启隧道时直接返回，不白等。
  const token = (() => { try { return getToken(); } catch { return null; } })();
  const autoIds = (() => {
    try {
      const a = readConfig().auto_start_tunnels;
      return Array.isArray(a) ? a : [];
    } catch {
      return [];
    }
  })();

  if (!token) {
    return {
      ok: true,
      statusBefore: before.status,
      statusAfter: r.out.trim(),
      settled: null,
      waited: false,
      reason: 'no-token',
    };
  }
  if (autoIds.length === 0) {
    return {
      ok: true,
      statusBefore: before.status,
      statusAfter: r.out.trim(),
      settled: null,
      waited: false,
      reason: 'no-auto-start-tunnels',
    };
  }

  let settled = null;
  for (let i = 0; i < 10; i++) {
    await sleep(2000);
    try {
      const tunnels = await apiGet('/tunnels');
      const auto = new Set(readConfig().auto_start_tunnels || []);
      const wanted = tunnels.filter((t) => auto.has(t.id));
      if (wanted.length && wanted.every((t) => t.online)) {
        settled = { waitedMs: (i + 1) * 2000, tunnels: wanted.map(slim) };
        break;
      }
    } catch {
      /* 网络抖动，继续等 */
    }
  }
  return { ok: true, statusBefore: before.status, statusAfter: r.out.trim(), settled };
}

/* ────────────────────────── 隧道解析 ────────────────────────── */

function slim(t) {
  return {
    id: t.id,
    name: t.name,
    node: t.node,
    type: t.type,
    local: `${t.local_ip}:${t.local_port}`,
    remote: t.remote,
    online: t.online,
    status: t.status,
    statusReason: t.status_reason ?? null,
    note: t.note || '',
  };
}

async function resolveTunnel(idOrName) {
  const tunnels = await apiGet('/tunnels');
  const q = String(idOrName).trim();
  const byId = tunnels.find((t) => String(t.id) === q);
  if (byId) return { tunnel: byId, all: tunnels };
  const byName = tunnels.filter((t) => (t.name || '').toLowerCase() === q.toLowerCase());
  if (byName.length === 1) return { tunnel: byName[0], all: tunnels };
  if (byName.length > 1) {
    throw new Error(`隧道名 "${q}" 匹配到多条: ${byName.map((t) => `${t.id}/${t.name}`).join(', ')}；请改用 id`);
  }
  throw new Error(
    `找不到隧道 "${q}"。当前账号下的隧道: ${tunnels.map((t) => `${t.id}=${t.name}`).join(', ') || '(空)'}`,
  );
}

/* ────────────────────────── 工具实现 ────────────────────────── */

async function toolListTunnels() {
  const [tunnels, nodes, user] = await Promise.all([
    apiGet('/tunnels'),
    apiGet('/nodes').catch(() => ({})),
    apiGet('/user/info').catch(() => null),
  ]);
  const nodeName = (id) => (nodes && nodes[id] ? nodes[id].name : null) || `node${id}`;
  const cfg = readConfig();
  const auto = new Set(cfg.auto_start_tunnels || []);
  return {
    count: tunnels.length,
    quota: user ? { used: tunnels.length, total: user.tunnels ?? null } : null,
    tunnels: tunnels.map((t) => ({
      ...slim(t),
      nodeName: nodeName(t.node),
      autoStart: auto.has(t.id),
    })),
    note: 'autoStart=true 表示该隧道写在 config.json 的 auto_start_tunnels 里，服务启动时会自动拉起。',
  };
}

async function toolUserInfo() {
  const u = await apiGet('/user/info');
  const [used, total] = Array.isArray(u.traffic) ? u.traffic : [null, null];
  return {
    id: u.id,
    name: u.name,
    realnameLevel: u.realname,
    speed: u.speed,
    tunnelQuota: u.tunnels,
    group: u.group ? { name: u.group.name, level: u.group.level, expiresAt: new Date(u.group.expires * 1000).toISOString() } : null,
    traffic: {
      usedBytes: used,
      totalBytes: total,
      usedGB: used != null ? +(used / 1024 ** 3).toFixed(2) : null,
      totalGB: total != null ? +(total / 1024 ** 3).toFixed(2) : null,
      usedPercent: used != null && total ? +((used / total) * 100).toFixed(2) : null,
    },
  };
}

async function toolNodes() {
  const nodes = await apiGet('/nodes');
  const list = Object.entries(nodes).map(([id, n]) => ({
    id: Number(id),
    name: n.name,
    host: n.host,
    description: n.description,
    ...(n.load !== undefined ? { load: n.load } : {}),
  }));
  return { count: list.length, nodes: list };
}

async function toolLocalStatus() {
  const procs = await listProcesses();
  const svc = await serviceStatus();
  const frpcPids = (procs.processes['frpc.exe'] || []).map((p) => p.pid);
  const conns = [];
  for (const pid of frpcPids) {
    for (const c of await listEstablished(pid)) conns.push({ pid, ...c });
  }
  const cfg = (() => { try { return readConfig(); } catch { return {}; } })();
  const auto = cfg.auto_start_tunnels || [];

  // 本地端口探测：对 auto_start 的隧道做本地回环探测
  let cloudTunnels = null;
  try { cloudTunnels = await apiGet('/tunnels'); } catch { /* 离线也能报本地状态 */ }

  const checks = [];
  if (cloudTunnels) {
    for (const t of cloudTunnels.filter((x) => auto.includes(x.id))) {
      const host = t.local_ip === '0.0.0.0' ? '127.0.0.1' : t.local_ip;
      const probe = await probeEndpoint(host, t.local_port, 3000);
      checks.push({
        id: t.id,
        name: t.name,
        local: `${host}:${t.local_port}`,
        cloudOnline: t.online,
        scheme: probe.scheme ?? null,
        localReachable: probe.ok === true || probe.status !== undefined,
        httpStatus: probe.status ?? null,
        httpServer: probe.server ?? null,
        title: probe.title ?? null,
        error: probe.ok ? null : (probe.error ?? probe.httpsError ?? null),
      });
    }
  }

  return {
    service: { name: SERVICE_NAME, status: svc.status, error: svc.error ?? null },
    processes: {
      'SakuraFrpService.exe': procs.processes['SakuraFrpService.exe'] || [],
      'SakuraLauncher.exe': procs.processes['SakuraLauncher.exe'] || [],
      'frpc.exe': procs.processes['frpc.exe'] || [],
    },
    frpcConnections: conns,
    nodeConnectionsEstablished: conns.length > 0,
    autoStartTunnels: auto,
    webbuiPort: cfg.webui_port ?? null,
    localChecks: checks,
    tokenPresent: Boolean(cfg.token),
    configPath: CONFIG_PATH,
  };
}

async function toolLogs(args = {}) {
  const limit = Math.min(Math.max(Number(args.limit ?? 60) || 60, 1), 2000);
  const filter = args.tunnel ? String(args.tunnel).toLowerCase() : null;

  if (!existsSync(LOG_DIR)) throw new Error(`日志目录不存在: ${LOG_DIR}`);
  const files = readdirSync(LOG_DIR)
    .filter((f) => f.toLowerCase().endsWith('.log'))
    .map((f) => ({ f, p: join(LOG_DIR, f), m: statSync(join(LOG_DIR, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);

  if (!files.length) throw new Error(`日志目录里没有 .log 文件: ${LOG_DIR}`);
  const latest = files[0];
  const raw = readFileSync(latest.p, 'utf8');
  let lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  if (filter) lines = lines.filter((l) => l.toLowerCase().includes(filter));
  const tail = lines.slice(-limit);

  return {
    file: latest.p,
    fileMtime: new Date(latest.m).toISOString(),
    totalMatchingLines: lines.length,
    returned: tail.length,
    filter: filter ?? null,
    lines: tail,
  };
}

async function toolStartTunnel(args = {}) {
  if (args.confirm !== true) {
    return {
      refused: true,
      reason: 'start_tunnel 是写操作（会重启 SakuraFrpService，期间该服务下所有隧道短暂中断）。确认执行请传 confirm: true。',
    };
  }
  const { tunnel } = await resolveTunnel(args.tunnel ?? args.id ?? args.name);
  const cfg = readConfig();
  const auto = Array.isArray(cfg.auto_start_tunnels) ? [...cfg.auto_start_tunnels] : [];

  if (tunnel.online) {
    return {
      changed: false,
      message: `隧道 ${tunnel.id}/${tunnel.name} 已经在线，无需启动。`,
      tunnel: slim(tunnel),
    };
  }
  if (auto.includes(tunnel.id)) {
    return {
      changed: false,
      message: `隧道 ${tunnel.id}/${tunnel.name} 已在 auto_start_tunnels 中但当前离线；可能正在重连。可用 logs 查看原因，或用 restart_service 强制重拉。`,
      tunnel: slim(tunnel),
      autoStartTunnels: auto,
    };
  }

  const backup = backupConfig();
  auto.push(tunnel.id);
  const next = { ...cfg, auto_start_tunnels: auto };
  writeConfig(next);

  let restart;
  try {
    restart = await restartServiceOrThrow({ context: 'start_tunnel' });
  } catch (e) {
    // 服务没重启成功 = 配置改了但没生效，把配置恢复回去再说
    let rollback = null;
    try {
      rollback = await restoreAutoStart(cfg.auto_start_tunnels ?? []);
    } catch (re) {
      rollback = { error: re.message };
    }
    const err = new Error(`${e.message}。已回滚 config.json。`);
    err.detail = { configBackup: backup, rollback, stage: 'restart' };
    throw err;
  }
  const after = await apiGet('/tunnels').catch(() => null);
  const now = after ? after.find((t) => t.id === tunnel.id) : null;

  return {
    changed: true,
    applied: true,
    action: 'start',
    tunnelId: tunnel.id,
    tunnelName: tunnel.name,
    configBackup: backup,
    autoStartTunnels: auto,
    service: restart,
    onlineNow: now ? now.online : null,
    verifyHint: now && !now.online ? '云端仍显示离线，请用 logs 查看该隧道最近输出。' : undefined,
  };
}

async function toolStopTunnel(args = {}) {
  if (args.confirm !== true) {
    return {
      refused: true,
      reason: 'stop_tunnel 是写操作（会重启 SakuraFrpService，期间该服务下所有隧道短暂中断）。确认执行请传 confirm: true。',
    };
  }
  const { tunnel } = await resolveTunnel(args.tunnel ?? args.id ?? args.name);
  const cfg = readConfig();
  const auto = Array.isArray(cfg.auto_start_tunnels) ? [...cfg.auto_start_tunnels] : [];

  if (!auto.includes(tunnel.id) && !tunnel.online) {
    return {
      changed: false,
      message: `隧道 ${tunnel.id}/${tunnel.name} 本来就没在运行，也不在 auto_start_tunnels 里。`,
      tunnel: slim(tunnel),
      autoStartTunnels: auto,
    };
  }
  if (!auto.includes(tunnel.id) && tunnel.online) {
    return {
      changed: false,
      warning: `隧道 ${tunnel.id}/${tunnel.name} 在线但不在 auto_start_tunnels 里，无法通过配置关闭。它可能是被其他 frpc 实例（手动/SakuraLauncher 界面）拉起的，需要在对应位置停止。`,
      tunnel: slim(tunnel),
      autoStartTunnels: auto,
    };
  }

  const backup = backupConfig();
  const nextAuto = auto.filter((id) => id !== tunnel.id);
  writeConfig({ ...cfg, auto_start_tunnels: nextAuto });

  let restart;
  try {
    restart = await restartServiceOrThrow({ context: 'stop_tunnel' });
  } catch (e) {
    let rollback = null;
    try {
      rollback = await restoreAutoStart(cfg.auto_start_tunnels ?? []);
    } catch (re) {
      rollback = { error: re.message };
    }
    const err = new Error(`${e.message}。已回滚 config.json。`);
    err.detail = { configBackup: backup, rollback, stage: 'restart' };
    throw err;
  }
  await sleep(3000);
  const after = await apiGet('/tunnels').catch(() => null);
  const now = after ? after.find((t) => t.id === tunnel.id) : null;

  return {
    changed: true,
    applied: true,
    action: 'stop',
    tunnelId: tunnel.id,
    tunnelName: tunnel.name,
    configBackup: backup,
    autoStartTunnels: nextAuto,
    service: restart,
    onlineNow: now ? now.online : null,
    verifyHint: now && now.online ? '云端仍显示在线，可能有 frpc 未随服务重启退出；检查 frpc 进程数。' : undefined,
  };
}

async function toolRestartService(args = {}) {
  if (args.confirm !== true) {
    return {
      refused: true,
      reason: 'restart_service 是写操作（该服务下所有隧道短暂中断）。确认执行请传 confirm: true。',
    };
  }
  // 这个工具不改 config，所以不需要备份；之前无条件备份，导致每次重启都往
  // mcp-backups/ 丢一个内容完全相同的文件。
  const restart = await restartServiceOrThrow({ context: 'restart_service' });
  const after = await apiGet('/tunnels').catch(() => null);
  return {
    changed: true,
    applied: true,
    action: 'restart_service',
    serviceName: SERVICE_NAME,
    service: restart,
    tunnelsNow: after ? after.map((t) => ({ id: t.id, name: t.name, online: t.online })) : null,
  };
}

async function toolSetAutoStart(args = {}) {
  if (args.confirm !== true) {
    return {
      refused: true,
      reason: 'set_auto_start 是写操作（改 config.json 并重启服务）。确认执行请传 confirm: true。',
    };
  }
  if (!Array.isArray(args.tunnelIds)) throw new Error('tunnelIds 必须是数组，例如 [10000001, 10000002]');
  const all = await apiGet('/tunnels');
  const wanted = args.tunnelIds.map((x) => Number(x));
  const unknown = wanted.filter((id) => !all.some((t) => t.id === id));
  if (unknown.length) throw new Error(`这些隧道 id 不在当前账号下: ${unknown.join(', ')}`);

  const cfg = readConfig();
  const backup = backupConfig();
  writeConfig({ ...cfg, auto_start_tunnels: wanted });
  let restart;
  try {
    restart = await restartServiceOrThrow({ context: 'set_auto_start' });
  } catch (e) {
    let rollback = null;
    try {
      rollback = await restoreAutoStart(cfg.auto_start_tunnels ?? []);
    } catch (re) {
      rollback = { error: re.message };
    }
    const err = new Error(`${e.message}。已回滚 config.json。`);
    err.detail = { configBackup: backup, rollback, stage: 'restart' };
    throw err;
  }
  await sleep(2000);
  const after = await apiGet('/tunnels').catch(() => null);
  return {
    changed: true,
    applied: true,
    action: 'set_auto_start',
    previous: cfg.auto_start_tunnels || [],
    now: wanted,
    configBackup: backup,
    service: restart,
    tunnelsNow: after ? after.map((t) => ({ id: t.id, name: t.name, online: t.online })) : null,
  };
}

/* ────────────────────────── 隧道增删改（写） ────────────────────────── */

const TUNNEL_NAME_RE = /^[A-Za-z0-9_]{3,20}$/;

/** 云端创建/编辑要求整体提交，这里把对象收敛成 API 认识的形状 */
function toCloudPayload(t) {
  const p = {
    id: t.id,
    name: t.name,
    type: t.type,
    node: t.node,
    local_ip: t.local_ip,
    local_port: t.local_port,
    remote: t.remote === undefined || t.remote === null ? '' : String(t.remote),
    note: t.note ?? '',
    extra: t.extra ?? '',
  };
  if (p.id === undefined) delete p.id;
  return p;
}

/**
 * 停隧道：从 config.json 的 auto_start_tunnels 移除 + 重启服务。
 * 返回原 auto_start_tunnels，供调用方回滚。
 */
/**
 * 重启服务，失败即抛。
 *
 * restartService() 本身返回 {ok:false, error} 而不抛，这对「调用方想知道细节」
 * 是合理的；但写操作不能把它当成成功——config 改了、服务没重启，等于配置与
 * 运行态脱节，而下一次服务重启时才暴露。
 *
 * 回滚路径传 throwOnFailure:false，因为回滚本身已经在错误分支里了，
 * 再抛会掩盖原始错误。
 */
/**
 * 写操作串行队列。
 *
 * readline 的 'line' 事件是同步 emit，async 回调的 Promise 没人 await ——
 * 多个 tools/call 会真正并行跑 handle。而每个写操作都是
 * 「同步读全量 config → 改 → 同步写全量 config → await 数秒到 120 秒的重启」。
 * 模型在一个 turn 里发多个 tool call 就会撞车：后写的覆盖先写的，
 * 而且各自触发一次 Restart-Service，第二次大概率撞上「服务正在启动中」。
 *
 * _backupSeq 只解决备份文件名，与 config 内容竞态无关。
 */
let _writeLock = Promise.resolve();

function withWriteLock(fn) {
  const run = _writeLock.then(fn, fn);
  // 队列本身不能因为某次失败而断掉
  _writeLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function restartServiceOrThrow({ throwOnFailure = true, context = '' } = {}) {
  const r = await restartService();
  if (!r.ok && throwOnFailure) {
    const e = new Error(
      `服务重启失败${context ? `（${context}）` : ''}: ${r.error || '未知原因'}` +
        (r.hint ? ` — ${r.hint}` : ''),
    );
    e.restartResult = r;
    e.stage = 'restart';
    throw e;
  }
  return r;
}

async function detachTunnel(id, opts = {}) {
  const cfg = readConfig();
  const before = Array.isArray(cfg.auto_start_tunnels) ? [...cfg.auto_start_tunnels] : [];
  if (!before.includes(id)) {
    return { changed: false, previous: before, current: before };
  }
  const backup = backupConfig();
  const next = before.filter((x) => x !== id);
  writeConfig({ ...cfg, auto_start_tunnels: next });
  let restart;
  try {
    restart = await restartServiceOrThrow({
      throwOnFailure: opts.throwOnFailure !== false,
      context: `detach ${id}`,
    });
  } catch (e) {
    // 服务没重启成功 = config 改了但没生效，必须写回去，否则「停了一半」
    let rollback = null;
    try {
      rollback = await restoreAutoStart(before);
    } catch (re) {
      rollback = { error: re.message };
    }
    e.detail = { ...(e.detail || {}), configBackup: backup, rollback, stage: 'restart' };
    throw e;
  }
  return { changed: true, previous: before, current: next, configBackup: backup, service: restart };
}

/** 挂隧道：加回 auto_start_tunnels + 重启服务 */
/**
 * 把隧道挂进 auto_start_tunnels（并集，不影响其他条目）。
 * 语义：确保这条隧道的 id 在里面。
 *
 * 注意历史 bug：这里曾经是 `previousAuto ? A : B`，而 `[]` 是 truthy ——
 * 当调用方传进一个空数组（隧道原本不在 auto_start 里）时走 A 分支，
 * 结果 target 里根本没有 id，隧道被「重新启动」成了不启动，
 * 而返回 changed:true。拆成两个函数就是为了让这两种语义不再共用一条分支。
 */
async function attachTunnel(id, opts = {}) {
  const cfg = readConfig();
  const before = Array.isArray(cfg.auto_start_tunnels) ? [...cfg.auto_start_tunnels] : [];
  const target = [...new Set([...before, id])];
  if (target.length === before.length && target.every((x, i) => x === before[i])) {
    // 已经是目标状态：不写盘、不重启服务（避免无意义的全局中断）
    return { changed: false, previous: before, current: before };
  }
  const backup = backupConfig();
  writeConfig({ ...cfg, auto_start_tunnels: target });
  const restart = await restartServiceOrThrow({ throwOnFailure: opts.throwOnFailure !== false, context: `attach ${id}` });
  return { changed: true, previous: before, current: target, configBackup: backup, service: restart };
}

/**
 * 把 auto_start_tunnels 恢复成给定快照（回滚用）。
 * 语义：原样恢复，原本不在的就不加。
 * 与 attachTunnel 分开，是因为「确保某条在里面」和「恢复成原状」是两件事。
 */
async function restoreAutoStart(previousAuto, opts = {}) {
  const cfg = readConfig();
  const before = Array.isArray(cfg.auto_start_tunnels) ? [...cfg.auto_start_tunnels] : [];
  const target = Array.isArray(previousAuto) ? [...previousAuto] : [];
  if (target.length === before.length && target.every((x, i) => x === before[i])) {
    return { changed: false, previous: before, current: before };
  }
  const backup = backupConfig();
  writeConfig({ ...cfg, auto_start_tunnels: target });
  // 回滚路径默认不抛：它本身已在错误分支里，再抛会掩盖原始错误
  const restart = await restartServiceOrThrow({
    throwOnFailure: opts.throwOnFailure === true,
    context: 'rollback',
  });
  return { changed: true, previous: before, current: target, configBackup: backup, service: restart };
}

/** 等云端把某条隧道标成 online，最多 attempts*interval ms */
/**
 * 等云端把某条隧道标成 online。
 * attempts/intervalMs 可用环境变量覆盖，测试里调成 3×50ms 就不用等 20 秒。
 * 顺带把 id 比较统一成 String：云端返回的 id 类型若从 number 漂到 string，
 * 严格 === 会等满全部轮次才报 online:false。
 */
async function waitForOnline(
  id,
  {
    attempts = Number(process.env.SAKURA_WAIT_ATTEMPTS ?? 10),
    intervalMs = Number(process.env.SAKURA_WAIT_INTERVAL ?? 2000),
  } = {},
) {
  for (let i = 0; i < attempts; i++) {
    await sleep(intervalMs);
    try {
      const all = await apiGet('/tunnels');
      const t = all.find((x) => String(x.id) === String(id));
      if (t?.online) return { online: true, waitedMs: (i + 1) * intervalMs, tunnel: slim(t) };
    } catch {
      /* 网络抖动继续等 */
    }
  }
  return { online: false, waitedMs: attempts * intervalMs };
}

async function toolCreateTunnel(args = {}) {
  if (args.confirm !== true) {
    return { refused: true, reason: 'create_tunnel 会在账号下新建一条隧道（占用隧道额度）。确认执行请传 confirm: true。' };
  }
  const name = String(args.name ?? '').trim();
  if (!TUNNEL_NAME_RE.test(name)) {
    throw new Error(`隧道名不合法: "${name}"。要求 3-20 个字符，只能用字母、数字和下划线。`);
  }
  const type = String(args.type ?? 'tcp').toLowerCase();
  if (!['tcp', 'udp', 'http', 'https'].includes(type)) {
    throw new Error(`type 必须是 tcp / udp / http / https 之一，收到 "${args.type}"`);
  }
  if (args.node === undefined || args.node === null) throw new Error('缺少 node（节点 id，可用 nodes 工具查）');
  if (!args.local_ip) throw new Error('缺少 local_ip');
  if (args.local_port === undefined || args.local_port === null) throw new Error('缺少 local_port');

  const payload = {
    name,
    type,
    node: Number(args.node),
    local_ip: String(args.local_ip),
    local_port: Number(args.local_port),
  };
  if (args.remote !== undefined && args.remote !== null && String(args.remote) !== '') {
    payload.remote = String(args.remote);
  }
  if (args.note) payload.note = String(args.note);
  if (args.extra) payload.extra = String(args.extra);

  const created = await apiPost('/tunnels', payload);

  // 云端返回体可能夹带 important_warning_for_ai 之类的提示字段，单独摘出来
  const { important_warning_for_ai, ...rest } = created || {};

  // 与既有行为保持一致：新建后默认启动，除非明确 start:false
  let started = null;
  let startFailed = null;
  if (args.start !== false && rest.id) {
    try {
      started = await attachTunnel(rest.id);
    } catch (e) {
      startFailed = e.message;
      started = { changed: false, error: e.message };
    }
  }

  const autoStarted = Boolean(
    args.start !== false && started && started.changed !== false && started.service?.ok !== false,
  );

  return {
    created: true,
    tunnel: {
      id: rest.id,
      name: rest.name,
      type: rest.type,
      node: rest.node,
      local: `${rest.local_ip}:${rest.local_port}`,
      remote: rest.remote,
      note: rest.note,
    },
    autoStarted,
    start: started,
    // 创建成功但没启动 = 云端有条占额度的僵尸隧道，必须显式告诉调用方
    ...(args.start === false
      ? {}
      : startFailed
        ? {
            degraded: true,
            warning: `隧道已创建（id=${rest.id}）但挂到 auto_start_tunnels 失败：${startFailed}。它目前占着隧道额度但不会自启，请用 list_tunnels 核对后手工处理。`,
          }
        : {}),
    ...(rest.id === undefined
      ? { degraded: true, warning: '云端返回体里没有 id，无法挂载到 auto_start_tunnels，请用 list_tunnels 核对。' }
      : {}),
    ...(important_warning_for_ai ? { cloudWarning: String(important_warning_for_ai).slice(0, 600) } : {}),
  };
}

async function toolEditTunnel(args = {}) {
  if (args.confirm !== true) {
    return {
      refused: true,
      reason:
        'edit_tunnel 是写操作：会停隧道 → 改云端配置 → 重新启动 → 验证。期间该隧道会短暂中断。确认执行请传 confirm: true。',
    };
  }
  const { tunnel } = await resolveTunnel(args.tunnel ?? args.id ?? args.name);

  const patchKeys = ['name', 'type', 'node', 'local_ip', 'local_port', 'remote', 'note', 'extra'];
  const provided = patchKeys.filter((k) => args[k] !== undefined);
  if (!provided.length) {
    throw new Error(`没有要改的字段。可改的字段: ${patchKeys.join(', ')}`);
  }
  if (args.name !== undefined && !TUNNEL_NAME_RE.test(String(args.name).trim())) {
    throw new Error(`隧道名不合法: "${args.name}"。要求 3-20 个字符，只能用字母、数字和下划线。`);
  }

  // 合并：以云端当前值为底，只覆盖显式传入的字段
  const merged = toCloudPayload({ ...tunnel, ...Object.fromEntries(provided.map((k) => [k, args[k]])) });
  const before = toCloudPayload(tunnel);

  const steps = [];

  // ── 步骤 1：先停（这是关键，在线改不会生效）
  let detach;
  try {
    detach = await detachTunnel(tunnel.id);
    steps.push({ step: 'stop', ...detach });
  } catch (e) {
    steps.push({ step: 'stop', ok: false, error: e.message });
    const err = new Error(`停隧道失败，未做任何云端修改: ${e.message}`);
    err.detail = { steps, before, merged, tunnelId: tunnel.id, tunnelName: tunnel.name, stage: 'stop' };
    throw err;
  }

  // ── 步骤 2：改云端配置
  let editResult;
  try {
    editResult = await apiPost('/tunnel/edit', merged);
    steps.push({ step: 'edit', ok: true, response: editResult });
  } catch (e) {
    steps.push({ step: 'edit', ok: false, error: e.message });
    // 改失败：把 auto_start_tunnels 恢复成 detach 之前的快照
    const rollback = await restoreAutoStart(detach.previous);
    steps.push({ step: 'rollback', ...rollback });
    const err = new Error(`修改配置失败，已回滚 auto_start: ${e.message}`);
    err.detail = { steps, before, merged, tunnelId: tunnel.id, tunnelName: tunnel.name };
    throw err;
  }

  // ── 步骤 3：重新启动（确保这条隧道在 auto_start 里）
  //
  // 这一步之前是裸的 await，没有 try。它一旦抛错，状态是：云端已改、
  // config 里没有这条隧道、服务已带着去掉它的 config 重启过一次 —— 隧道停机，
  // 无自动恢复，而且因为异常在 return 之前，steps（含备份路径）全都丢了，
  // 调用方不知道该回滚到哪个文件。
  let attach;
  try {
    attach = await attachTunnel(tunnel.id);
    steps.push({ step: 'start', ...attach });
  } catch (e) {
    steps.push({ step: 'start', ok: false, error: e.message });
    // 再试一次：这次只加 id，不清空，尽力把隧道拉回来
    let retry = null;
    try {
      retry = await attachTunnel(tunnel.id, { throwOnFailure: false });
      steps.push({ step: 'start-retry', ...retry });
    } catch (re) {
      retry = { error: re.message };
      steps.push({ step: 'start-retry', ok: false, error: re.message });
    }
    const err = new Error(
      `隧道配置已在云端改好，但重新启动失败: ${e.message}。` +
        `云端改动已生效，需要手工确认服务状态。`,
    );
    err.detail = {
      steps,
      before,
      merged,
      after: null,
      tunnelId: tunnel.id,
      tunnelName: tunnel.name,
      configBackup: detach.configBackup,
      degraded: true,
      retry,
    };
    throw err;
  }

  // ── 步骤 4：验证真的起来了
  const verify = await waitForOnline(tunnel.id);
  steps.push({ step: 'verify', ...(verify.online ? { online: true, waitedMs: verify.waitedMs } : { online: false, waitedMs: verify.waitedMs }) });

  // 云端读回，确认字段真的落了
  let after = null;
  try {
    const all = await apiGet('/tunnels');
    const t = all.find((x) => x.id === tunnel.id);
    if (t) after = slim(t);
  } catch { /* ignore */ }

  const changedFields = provided.filter((k) => String(before[k] ?? '') !== String(merged[k] ?? ''));

  return {
    changed: changedFields.length > 0,
    tunnelId: tunnel.id,
    tunnelName: merged.name,
    changedFields,
    before,
    after,
    steps,
    verification: {
      online: verify.online,
      note: verify.online
        ? '隧道已在线。注意 online 只说明 frpc 活着，若要确认端口真的在转发，请用 local_status 或直接访问目标地址。'
        : '隧道未在预期时间内上线，请用 logs 查看该隧道最近输出。',
    },
  };
}

async function toolDeleteTunnel(args = {}) {
  if (args.confirm !== true) {
    return {
      refused: true,
      reason: 'delete_tunnel 会永久删除隧道（不可恢复，公网入口立即失效）。确认执行请传 confirm: true。',
    };
  }
  const { tunnel } = await resolveTunnel(args.tunnel ?? args.id ?? args.name);

  // 双保险：传了 confirm 还要名字对得上，防止 id 抄错删错
  if (args.name !== undefined && String(args.name) !== tunnel.name) {
    throw new Error(`名字不匹配，拒绝删除。当前 id=${tunnel.id} 的隧道名是 "${tunnel.name}"，你给的是 "${args.name}"。`);
  }

  const steps = [];
  // 先停再删，避免删完 frpc 还挂着已经不存在的东西
  let detach;
  try {
    detach = await detachTunnel(tunnel.id);
    steps.push({ step: 'stop', ...detach });
  } catch (e) {
    steps.push({ step: 'stop', ok: false, error: e.message });
    const err = new Error(`停隧道失败，未执行删除: ${e.message}`);
    err.detail = { steps, tunnelId: tunnel.id, tunnelName: tunnel.name, stage: 'stop' };
    throw err;
  }

  let del;
  try {
    // 注意：ids 必须是字符串，传数组会让服务端 Java 层抛 ClassCastException
    del = await apiPost('/tunnel/delete', { ids: String(tunnel.id) });
    steps.push({ step: 'delete', ok: true, response: del });
  } catch (e) {
    steps.push({ step: 'delete', ok: false, error: e.message });
    const rollback = await restoreAutoStart(detach.previous);
    steps.push({ step: 'rollback', ...rollback });
    throw new Error(`删除失败，已回滚 auto_start: ${e.message}`);
  }

  // 云端可能用 number 或 string 返回 id，统一按字符串比较，
  // 否则删成功了也会被判成 deleted:false，用户会再删一次然后拿到「找不到隧道」。
  const deletedOk = Array.isArray(del?.deleted)
    && del.deleted.some((x) => String(x) === String(tunnel.id));
  return {
    deleted: deletedOk,
    tunnelId: tunnel.id,
    tunnelName: tunnel.name,
    steps,
    ...(deletedOk ? {} : { warning: '云端返回未包含该 id，请用 list_tunnels 复查是否真的删掉了。' }),
  };
}



const TOOLS = [
  {
    name: 'list_tunnels',
    description: '列出 SakuraFrp 账号下的全部隧道（含节点名、本地/远端端口、在线状态、是否开机自启）。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolListTunnels,
  },
  {
    name: 'user_info',
    description: '账户信息：流量用量与配额、限速、隧道数配额、实名等级、VIP 到期时间。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolUserInfo,
  },
  {
    name: 'nodes',
    description: '列出全部可用节点（含 host 与说明）。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolNodes,
  },
  {
    name: 'local_status',
    description: '本机状态：SakuraFrpService / SakuraLauncher / frpc 进程存活、frpc 与节点的 TCP 连接、当前 auto_start_tunnels、各隧道本地端口是否真的可访问、WebUI 端口。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: toolLocalStatus,
  },
  {
    name: 'logs',
    description: '读取 SakuraFrpService 最新日志文件的尾部若干行，可按隧道名过滤。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回行数，默认 60，范围 1-2000' },
        tunnel: { type: 'string', description: '按隧道名过滤（不区分大小写），如 jellyfin' },
      },
      additionalProperties: false,
    },
    handler: toolLogs,
  },
  {
    name: 'start_tunnel',
    description: '启动指定隧道（按 id 或 name）。写操作：把隧道加入 auto_start_tunnels 并重启 SakuraFrpService，服务下所有隧道会短暂中断。必须传 confirm: true。',
    inputSchema: {
      type: 'object',
      properties: {
        tunnel: { type: ['string', 'number'], description: '隧道 id 或隧道名' },
        confirm: { type: 'boolean', description: '确认执行写操作' },
      },
      required: ['tunnel'],
      additionalProperties: false,
    },
    handler: toolStartTunnel,
  },
  {
    name: 'stop_tunnel',
    description: '停止指定隧道（按 id 或 name）。写操作：把隧道从 auto_start_tunnels 移除并重启服务。必须传 confirm: true。',
    inputSchema: {
      type: 'object',
      properties: {
        tunnel: { type: ['string', 'number'], description: '隧道 id 或隧道名' },
        confirm: { type: 'boolean', description: '确认执行写操作' },
      },
      required: ['tunnel'],
      additionalProperties: false,
    },
    handler: toolStopTunnel,
  },
  {
    name: 'restart_service',
    description: '重启 Windows 服务 SakuraFrpService（该服务下所有隧道短暂中断后自动恢复）。必须传 confirm: true。',
    inputSchema: {
      type: 'object',
      properties: { confirm: { type: 'boolean', description: '确认执行写操作' } },
      additionalProperties: false,
    },
    handler: toolRestartService,
  },
  {
    name: 'set_auto_start',
    description: '整体设置 auto_start_tunnels 并重启服务（用于一次性打开/关闭多条）。必须传 confirm: true。',
    inputSchema: {
      type: 'object',
      properties: {
        tunnelIds: { type: 'array', items: { type: 'number' }, description: '要开机自启的隧道 id 列表（其余会被关掉）' },
        confirm: { type: 'boolean', description: '确认执行写操作' },
      },
      required: ['tunnelIds'],
      additionalProperties: false,
    },
    handler: toolSetAutoStart,
  },
  {
    name: 'create_tunnel',
    description:
      '在账号下新建一条隧道。写操作，占用隧道额度，必须传 confirm: true。name 要求 3-20 字符仅字母数字下划线；remote 留空则自动分配远端端口。默认创建后即启动（start:false 可关）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '隧道名，3-20 字符，只能字母数字下划线' },
        type: { type: 'string', description: 'tcp / udp / http / https，默认 tcp' },
        node: { type: 'number', description: '节点 id，可用 nodes 工具查' },
        local_ip: { type: 'string', description: '本地地址，通常是 127.0.0.1' },
        local_port: { type: 'number', description: '本地端口' },
        remote: { type: 'string', description: '远端端口；留空自动分配' },
        note: { type: 'string', description: '备注' },
        extra: { type: 'string', description: '附加信息' },
        start: { type: 'boolean', description: '创建后是否立即启动，默认 true' },
        confirm: { type: 'boolean', description: '确认执行写操作' },
      },
      required: ['name', 'node', 'local_ip', 'local_port'],
      additionalProperties: false,
    },
    handler: toolCreateTunnel,
  },
  {
    name: 'edit_tunnel',
    description:
      '修改已有隧道配置。写操作，必须传 confirm: true。严格按「停隧道 → 改云端配置 → 重新启动 → 验证上线」四步执行：在线直接改云端不会生效，frpc 不会热重载配置。只覆盖显式传入的字段，其余沿用云端当前值。',
    inputSchema: {
      type: 'object',
      properties: {
        tunnel: { type: ['string', 'number'], description: '隧道 id 或隧道名' },
        name: { type: 'string', description: '新隧道名（3-20 字符字母数字下划线）' },
        type: { type: 'string', description: 'tcp / udp / http / https' },
        node: { type: 'number', description: '新节点 id' },
        local_ip: { type: 'string', description: '新本地地址' },
        local_port: { type: 'number', description: '新本地端口' },
        remote: { type: 'string', description: '新远端端口' },
        note: { type: 'string', description: '备注' },
        extra: { type: 'string', description: '附加信息' },
        confirm: { type: 'boolean', description: '确认执行写操作' },
      },
      required: ['tunnel'],
      additionalProperties: false,
    },
    handler: toolEditTunnel,
  },
  {
    name: 'delete_tunnel',
    description:
      '永久删除隧道。写操作，必须传 confirm: true。不可恢复，公网入口立即失效。会先停隧道再删除，删除失败自动回滚。可额外传 name 做二次校验防止删错。',
    inputSchema: {
      type: 'object',
      properties: {
        tunnel: { type: ['string', 'number'], description: '隧道 id 或隧道名' },
        name: { type: 'string', description: '可选：隧道名二次校验，不匹配则拒绝删除' },
        confirm: { type: 'boolean', description: '确认执行写操作' },
      },
      required: ['tunnel'],
      additionalProperties: false,
    },
    handler: toolDeleteTunnel,
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

/* ────────────────────────── MCP stdio 传输 ────────────────────────── */

/**
 * 输出 sink。默认写 process.stdout；
 * 测试可以临时换掉它，避免劫持 stdout 跟测试 reporter 抢输出。
 */
let _sink = (line) => process.stdout.write(line);

function setOutputSink(fn) {
  const prev = _sink;
  _sink = fn || ((line) => process.stdout.write(line));
  return prev;
}

function send(msg) {
  _sink(JSON.stringify(msg) + '\n');
}

function ok(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}

const SUPPORTED_PROTOCOLS = ['2024-11-05'];
const DEFAULT_PROTOCOL = '2024-11-05';

async function handle(msg) {
  const { id, method, params } = msg;

  // JSON-RPC 通知语义：没有 id（或 id 为 null）的消息不应产生响应。
  // 按 id 索引响应的严格客户端遇到 id:null 会错配或挂起。
  const isNotification = id === undefined || id === null;

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    // 只回自己真正实现的版本；客户端要求更高版本时回落，而不是假装支持
    const negotiated = SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL;
    if (isNotification) return;
    ok(id, {
      protocolVersion: negotiated,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'sakurafrp', version: SERVER_VERSION },
      instructions:
        'SakuraFrp 启动器控制面。只读工具直接调用；create_tunnel / edit_tunnel / delete_tunnel / start_tunnel / stop_tunnel / restart_service / set_auto_start 会重启 Windows 服务（所有隧道短暂中断），需要 confirm: true。',
    });
    return;
  }

  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (isNotification) return; // 其余通知类消息一律不回包
  if (method === 'ping') { ok(id, {}); return; }

  if (method === 'tools/list') {
    ok(id, {
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    });
    return;
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const tool = TOOL_MAP.get(name);
    if (!tool) { fail(id, -32602, `未知工具: ${name}`); return; }
    try {
      // 写操作串行化，读操作直接跑
      const isWrite = tool.inputSchema?.properties && 'confirm' in tool.inputSchema.properties;
      const result = isWrite ? await withWriteLock(() => tool.handler(args)) : await tool.handler(args);
      // 被 confirm 闸门拒掉的不该显示为「调用成功」——客户端要能一眼看出什么都没做
      const refused = result && typeof result === 'object' && result.refused === true;
      ok(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        ...(refused ? { isError: true } : {}),
      });
    } catch (e) {
      // 把 e.detail 一并传出去：写操作中途失败时，steps / configBackup /
      // 已完成的云端变更都在里面，只回一个 message 会让调用方无法回滚。
      const payload = { error: e.message };
      if (e.detail !== undefined) payload.detail = e.detail;
      if (e.stage !== undefined) payload.stage = e.stage;
      if (e.restartResult !== undefined) payload.restartResult = e.restartResult;
      ok(id, {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError: true,
      });
    }
    return;
  }

  if (method === 'resources/list') { ok(id, { resources: [] }); return; }
  if (method === 'prompts/list') { ok(id, { prompts: [] }); return; }

  if (!isNotification) fail(id, -32601, `不支持的方法: ${method}`);
}

/* ────────────────────────── MCP stdio 循环 ────────────────────────── */

function startServer() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
      return;
    }
    try {
      await handle(msg);
    } catch (e) {
      if (msg && msg.id !== undefined) fail(msg.id, -32603, `内部错误: ${e.message}`);
    }
  });

  rl.on('close', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  process.stderr.write(`[sakurafrp-mcp] ready v${SERVER_VERSION} config=${CONFIG_PATH}\n`);
}

// 只在被直接执行时启动 stdio 循环；被测试 import 时不启动
const isMain = (() => {
  try {
    return process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isMain) startServer();

/* ────────────────────────── 测试导出 ────────────────────────── */

export { TOOLS, TOOL_MAP, handle, slim, TUNNEL_NAME_RE, toCloudPayload, ts, probeEndpoint, setOutputSink };
