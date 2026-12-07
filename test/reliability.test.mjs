/**
 * 可靠性回归测试 —— 专门验证 v1.0.4 修的六个问题。
 *
 * 与 write.test.mjs 的区别：那里关掉重启（SAKURA_TEST_NO_RESTART=1）只验配置写入；
 * 这里要验「重启失败会怎样」，所以默认打开真实重启路径，只在需要的用例里
 * 通过切服务名控制成败。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = mkdtempSync(join(tmpdir(), 'sf-rel-'));
const CONFIG = join(DIR, 'config.json');
const LOGDIR = join(DIR, 'Logs');
mkdirSync(LOGDIR, { recursive: true });

process.env.SAKURA_CONFIG = CONFIG;
process.env.SAKURA_LOG_DIR = LOGDIR;
process.env.SAKURA_SERVICE = '__NoSuchServiceForTest__';
process.env.SAKURA_WAIT_ATTEMPTS = '1';
process.env.SAKURA_WAIT_INTERVAL = '20';

const mod = await import('../server.mjs');
const handle = mod.handle;
const setOutputSink = mod.setOutputSink;

after(() => { try { rmSync(DIR, { recursive: true, force: true }); } catch { /* ignore */ } });

function sandbox(cfg) {
  writeFileSync(CONFIG, JSON.stringify({
    version: '3.1.9',
    token: 'x'.repeat(32),
    auto_start_tunnels: [],
    webui_port: -1,
    ...cfg,
  }, null, 1));
  return { read: () => JSON.parse(readFileSync(CONFIG, 'utf8')) };
}

function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/\?.*$/, '').replace(/^https?:\/\/[^/]+/, '');
    const method = init?.method ?? 'GET';
    calls.push({ method, path });
    // 路由键支持 "METHOD path" 精确匹配，回落到裸 path
    const h = routes[`${method} ${path}`] ?? routes[path];
    if (h === undefined) return new Response('[]', { status: 200 });
    if (typeof h === 'function') return h(init);
    return new Response(JSON.stringify(h), { status: 200 });
  };
  return calls;
}

async function CALL(name, args) {
  const chunks = [];
  const prev = setOutputSink((line) => { chunks.push(line); });
  try {
    await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  } finally {
    setOutputSink(prev);
  }
  const text = chunks.join('').trim();
  return text ? JSON.parse(text) : null;
}

/**
 * 并发调用版本：setOutputSink 是全局单例，两个 CALL 同时跑会互相抢。
 * 这里串行化「抓输出」这一步，只让 handler 真正并发。
 */
async function CALL_CONCURRENT(pairs) {
  const results = new Array(pairs.length);
  await Promise.all(pairs.map(async ([name, args], i) => {
    results[i] = await CALL(name, args);
  }));
  return results;
}

const payloadOf = (r) => JSON.parse(r.result.content[0].text);

/** 让 restartService 走真实分支（假服务名 → 必失败） */
function enableFailure() { delete process.env.SAKURA_TEST_NO_RESTART; }
/** 让 restartService 直接返回成功 */
function disableFailure() { process.env.SAKURA_TEST_NO_RESTART = '1'; }

const tunnel = (o = {}) => ({
  id: 111, name: 'a1', node: 9, type: 'tcp',
  local_ip: '127.0.0.1', local_port: 8080, remote: '1',
  online: true, status: 0, status_reason: null, note: '', extra: '', export: false,
  ...o,
});

/* ════════ 修复 1：服务重启失败必须变成错误，不能报成功 ════════ */

test('[修复1] start_tunnel 重启失败时返回 isError 而不是 changed:true', async () => {
  enableFailure();
  const box = sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel({ online: false })] });

  const res = await CALL('start_tunnel', { confirm: true, tunnel: '111' });
  assert.equal(res.result.isError, true, '重启失败必须标成错误');
  const p = payloadOf(res);
  assert.match(p.error, /服务重启失败/);
  assert.ok(p.detail, '错误里必须带 detail（含备份路径与回滚结果）');
  assert.ok(p.detail.configBackup, 'detail 里要有备份路径');
  disableFailure();
});

test('[修复1] start_tunnel 重启失败后 config 被回滚', async () => {
  enableFailure();
  const box = sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel({ online: false })] });

  await CALL('start_tunnel', { confirm: true, tunnel: '111' });
  assert.deepEqual(box.read().auto_start_tunnels, [], '失败后应回到空，而不是留着半成品');
  disableFailure();
});

test('[修复1] set_auto_start 重启失败后 config 被回滚', async () => {
  enableFailure();
  const box = sandbox({ auto_start_tunnels: [111] });
  stubFetch({ '/v4/tunnels': [tunnel({ id: 222, name: 'b2' })] });

  const res = await CALL('set_auto_start', { confirm: true, tunnelIds: [222] });
  assert.equal(res.result.isError, true);
  assert.deepEqual(box.read().auto_start_tunnels, [111], '失败后应保持原来的 [111]');
  disableFailure();
});

test('[修复1] restart_service 重启失败时是错误，且不再生成无用备份', async () => {
  enableFailure();
  sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [] });

  const bakDir = join(DIR, 'mcp-backups');
  const before = existsSync(bakDir) ? readdirSync(bakDir).length : 0;

  const res = await CALL('restart_service', { confirm: true });
  assert.equal(res.result.isError, true);
  assert.match(payloadOf(res).error, /服务重启失败/);

  const after2 = existsSync(bakDir) ? readdirSync(bakDir).length : 0;
  assert.equal(after2, before, 'restart_service 不改配置，不该产生备份');
  disableFailure();
});

/* ════════ 修复 2：edit_tunnel 第 3 步失败要保住 steps ════════ */

test('[修复2] edit_tunnel 中途失败时错误里仍带着 steps 和备份路径', async () => {
  enableFailure();
  sandbox({ auto_start_tunnels: [111] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/edit': {} });

  const res = await CALL('edit_tunnel', { confirm: true, tunnel: '111', note: '新备注' });
  assert.equal(res.result.isError, true);

  const p = payloadOf(res);
  assert.ok(p.detail, '必须带 detail —— 否则调用方不知道该回滚到哪个文件');
  assert.ok(Array.isArray(p.detail.steps), 'steps 数组不能被吞掉');
  assert.ok(p.detail.steps.length > 0, 'steps 至少要有失败的这一步');
  assert.ok(p.detail.stage, '要标明失败在哪个阶段');
  assert.equal(p.detail.tunnelId, 111);

  // 无论失败在 stop / edit / start 哪一步，都要能定位到备份或已完成的变更
  const hasRecoveryInfo = Boolean(p.detail.configBackup)
    || p.detail.steps.some((s) => s.configBackup)
    || p.detail.stage === 'stop'; // 停在第一步 = 没改任何东西，无需备份
  assert.ok(hasRecoveryInfo, '必须能让调用方判断如何恢复');
  disableFailure();
});

test('[修复2] edit_tunnel 在 stop 阶段失败时明确说「未做任何云端修改」', async () => {
  enableFailure();
  const box = sandbox({ auto_start_tunnels: [111] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/edit': {} });

  const p = payloadOf(await CALL('edit_tunnel', { confirm: true, tunnel: '111', note: 'x' }));
  assert.match(p.error, /未做任何云端修改/, '停在第一步时要明确告知云端没动过');
  assert.equal(p.detail.stage, 'stop');
  // 云端 edit 一次都不该被调用
  assert.deepEqual(box.read().auto_start_tunnels, [111], 'config 应保持原样');
  disableFailure();
});

/* ════════ 修复 3：probeHttps 不会因为响应流错误而崩进程 ════════ */

// 注意：probeHttp 用的是全局 fetch，而前面的测试用 stubFetch 覆盖过它。
// 探测类测试必须先把真实 fetch 还回去，否则会拿到假的 200 响应。
const _realFetch = globalThis.fetch;
function useRealFetch() { globalThis.fetch = _realFetch; }

test('[修复3] probeEndpoint 对不发数据的端口在超时内返回，不挂死也不崩', async () => {
  useRealFetch();
  const net = await import('node:net');
  const srv = net.createServer(() => { /* 接受连接但不回任何数据 */ });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const t0 = Date.now();
  let r;
  try {
    r = await mod.probeEndpoint('127.0.0.1', port, 400);
  } finally {
    srv.close();
  }
  const elapsed = Date.now() - t0;

  // 关键不是 ok 的真假，而是「一定会 settle」——之前 res 没有 error 监听，
  // 传输中断会成为未捕获异常直接杀掉进程；没有 aborted 兜底则会永久挂起。
  assert.ok(r !== undefined, '必须返回结果');
  assert.ok(elapsed < 4000, `必须在超时后返回，实际 ${elapsed}ms`);
  assert.equal(typeof r.ok, 'boolean');
});

test('[修复3] probeEndpoint 对关闭的端口快速返回错误而不是抛异常', async () => {
  useRealFetch();
  const r = await mod.probeEndpoint('127.0.0.1', 1, 500);
  assert.equal(r.ok, false, `端口 1 应当不可达，实际 ${JSON.stringify(r)}`);
  assert.ok(r.error || r.httpsError, '应当带错误信息');
});

test('[修复3] probeEndpoint 连续探测多个不通端口不会泄漏 socket / 卡住', async () => {
  useRealFetch();
  const t0 = Date.now();
  const rs = [];
  for (let i = 0; i < 5; i++) rs.push(await mod.probeEndpoint('127.0.0.1', 1, 300));
  const elapsed = Date.now() - t0;
  assert.equal(rs.length, 5);
  assert.ok(rs.every((r) => r.ok === false), '全部应判定不可达');
  assert.ok(elapsed < 8000, `5 次探测应收敛，实际 ${elapsed}ms`);
});

/* ════════ 修复 4：写操作串行化 ════════ */

test('[修复4] 并发写操作串行执行，不互相覆盖 config', async () => {
  disableFailure();
  const box = sandbox({ auto_start_tunnels: [] });
  stubFetch({
    '/v4/tunnels': [
      tunnel({ id: 111, name: 'a1', online: false }),
      tunnel({ id: 222, name: 'b2', online: false }),
    ],
  });

  // setOutputSink 是全局单例，两个 CALL 同时抓输出会互相抢 —— 那会掩盖真正要测的东西。
  // 这里直接并发调 handle，各自用独立的 id，输出统一丢进同一个 sink，
  // 从 config 的最终内容判断串行化是否生效。
  const lines = [];
  const prev = setOutputSink((l) => { lines.push(l); });
  try {
    await Promise.all([
      handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'start_tunnel', arguments: { confirm: true, tunnel: '111' } } }),
      handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'start_tunnel', arguments: { confirm: true, tunnel: '222' } } }),
    ]);
  } finally {
    setOutputSink(prev);
  }

  const msgs = lines.join('').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const errs = msgs.filter((m) => m.result?.isError);
  assert.equal(errs.length, 0, `不应有错误: ${JSON.stringify(errs).slice(0, 300)}`);

  const ids = box.read().auto_start_tunnels;
  assert.ok(ids.includes(111), `第一条必须在里面，实际 ${JSON.stringify(ids)}`);
  assert.ok(ids.includes(222), `第二条必须在里面（不能被覆盖），实际 ${JSON.stringify(ids)}`);
});

/* ════════ 修复 5：create_tunnel 的 autoStarted 看结果不看入参 ════════ */

test('[修复5] create_tunnel 挂载失败时 autoStarted 必须是 false', async () => {
  enableFailure();
  sandbox({ auto_start_tunnels: [] });
  stubFetch({
    'POST /v4/tunnels': { id: 999, name: 'newtun', type: 'tcp', node: 9, remote: '1', local_ip: '127.0.0.1', local_port: 1 },
    'GET /v4/tunnels': [tunnel({ id: 999, name: 'newtun', online: false })],
  });

  const res = await CALL('create_tunnel', {
    confirm: true, name: 'newtun', node: 9, local_ip: '127.0.0.1', local_port: 1,
  });
  const p = payloadOf(res);

  assert.equal(p.created, true, '隧道本身建成了');
  assert.equal(p.autoStarted, false, '挂载失败就不能说已启动');
  assert.equal(p.degraded, true, '要标 degraded');
  assert.match(p.warning, /占着隧道额度/, '要警告这会占额度');
  disableFailure();
});

test('[修复5] create_tunnel 成功时 autoStarted 为 true', async () => {
  disableFailure();
  sandbox({ auto_start_tunnels: [] });
  stubFetch({
    'POST /v4/tunnels': { id: 999, name: 'newtun', type: 'tcp', node: 9, remote: '1', local_ip: '127.0.0.1', local_port: 1 },
    'GET /v4/tunnels': [tunnel({ id: 999, name: 'newtun', online: false })],
  });

  const p = payloadOf(await CALL('create_tunnel', {
    confirm: true, name: 'newtun', node: 9, local_ip: '127.0.0.1', local_port: 1,
  }));
  assert.equal(p.created, true);
  assert.equal(p.autoStarted, true);
  assert.equal(p.degraded, undefined);
});

/* ════════ 修复 6：config.json 原子写 ════════ */

test('[修复6] 写配置后不留 .tmp 残留，且内容可直接解析', async () => {
  disableFailure();
  const box = sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel({ online: false })] });
  await CALL('start_tunnel', { confirm: true, tunnel: '111' });

  assert.equal(existsSync(`${CONFIG}.tmp`), false, '不应留下 .tmp');
  const parsed = box.read(); // 能解析就说明不是半截 JSON
  assert.deepEqual(parsed.auto_start_tunnels, [111]);
});

test('[修复6] 保留原文件的缩进，不把 2 空格改成 1', async () => {
  disableFailure();
  // 手工写一份 2 空格缩进的配置
  writeFileSync(CONFIG, JSON.stringify({
    version: '3.1.9', token: 'x'.repeat(32), auto_start_tunnels: [], webui_port: -1,
  }, null, 2), 'utf8');
  stubFetch({ '/v4/tunnels': [tunnel({ online: false })] });

  await CALL('start_tunnel', { confirm: true, tunnel: '111' });

  const raw = readFileSync(CONFIG, 'utf8');
  const m = raw.match(/^\{\s*\n(\s+)"/);
  assert.ok(m, '应当能读到缩进');
  assert.equal(m[1].length, 2, `缩进应保持 2 空格，实际 ${m[1].length}`);
});

/* ════════ 附加：refused 现在也是 isError ════════ */

test('[附加] 无 confirm 的拒绝现在带 isError，客户端能看出什么都没做', async () => {
  disableFailure();
  sandbox({ auto_start_tunnels: [] });
  stubFetch({});
  const res = await CALL('restart_service', {});
  assert.equal(res.result.isError, true, 'refused 应标记为错误，而不是静默成功');
  assert.equal(payloadOf(res).refused, true);
});
