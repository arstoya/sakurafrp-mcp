/**
 * 写操作测试 —— 用沙箱配置 + stub fetch，绝不碰真实服务或真实 config.json。
 *
 * 关键约束：`CONFIG_PATH` 是 server.mjs 顶层的常量，**模块第一次 import 时就固定**。
 * 所以所有测试必须共用一个沙箱目录，在 import 之前设定 env，之后每个测试只重置
 * 配置文件内容，不删目录。
 *
 * 隔离三件套：
 *   SAKURA_CONFIG  = 临时目录里的一次性配置
 *   SAKURA_SERVICE = __NoSuchServiceForTest__（restartService 必失败，不会真重启服务）
 *   globalThis.fetch = stub（所有云端调用走假数据）
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── 必须在 import server.mjs 之前设定 ──
const DIR = mkdtempSync(join(tmpdir(), 'sf-test-'));
const CONFIG = join(DIR, 'config.json');
const LOGDIR = join(DIR, 'Logs');
mkdirSync(LOGDIR, { recursive: true });

process.env.SAKURA_CONFIG = CONFIG;
process.env.SAKURA_LOG_DIR = LOGDIR;
process.env.SAKURA_SERVICE = '__NoSuchServiceForTest__';
process.env.SAKURA_WAIT_ATTEMPTS = '1';
process.env.SAKURA_WAIT_INTERVAL = '20';
// 默认让 restartService 直接返回成功：这些测试关心的是「config 写成什么」，
// 不是真的去重启服务。「重启失败要报错」另有一组测试，会临时关掉这个钩子。
process.env.SAKURA_TEST_NO_RESTART = '1';

// 用顶层 await 拿模块：env 必须在上面的赋值之后才生效，
// 而 CONFIG_PATH 是模块顶层常量，import 时就固定。
const mod = await import('../server.mjs');
const handle = mod.handle;
const setOutputSink = mod.setOutputSink;

after(() => { try { rmSync(DIR, { recursive: true, force: true }); } catch { /* ignore */ } });

/** 重置沙箱配置 */
function sandbox(cfg) {
  writeFileSync(CONFIG, JSON.stringify({
    version: '3.1.9',
    token: 'x'.repeat(32),
    auto_start_tunnels: [],
    webui_port: -1,
    ...cfg,
  }, null, 1));
  return {
    read: () => JSON.parse(readFileSync(CONFIG, 'utf8')),
  };
}

/** 替换 globalThis.fetch，记录调用 */
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/\?.*$/, '').replace(/^https?:\/\/[^/]+/, '');
    calls.push({ method: init?.method ?? 'GET', path });
    const handler = routes[path];
    if (handler === undefined) return new Response('[]', { status: 200 });
    if (typeof handler === 'function') return handler(init);
    return new Response(JSON.stringify(handler), { status: 200 });
  };
  return calls;
}

/** 调一个工具，返回解析后的 payload。
 *  用 setOutputSink 接管输出，不碰 process.stdout —— 否则会和测试 reporter 抢 stdout。 */
async function CALL(name, args) {
  const chunks = [];
  const prev = setOutputSink((line) => { chunks.push(line); });
  try {
    await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  } finally {
    setOutputSink(prev);
  }
  const text = chunks.join('').trim();
  if (!text) return null;
  const lines = text.split('\n').filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* 继续往前找 */ }
  }
  throw new Error(`CALL(${name}) 没有捕获到可解析的 JSON-RPC 响应，原始输出前 200 字: ${text.slice(0, 200)}`);
}

const payloadOf = (res) => JSON.parse(res.result.content[0].text);

const tunnel = (over = {}) => ({
  id: 111, name: 'a1', node: 9, type: 'tcp',
  local_ip: '127.0.0.1', local_port: 8080, remote: '1',
  online: true, status: 0, status_reason: null, note: '', extra: '', export: false,
  ...over,
});

/* ────────────── 回归：attachTunnel 的 [] truthy 陷阱 ────────────── */

test('edit_tunnel 对「在线但非自启」的隧道必须把它挂回 auto_start', async () => {
  // 修复前的 bug：detach 返回 previous=[]，attach 里 `[] ? A : B` 走 A 分支，
  // 结果 auto_start_tunnels 保持为空，服务重启后隧道下线，但返回值说 changed:true。
  const box = sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/edit': {} });

  const out = payloadOf(await CALL('edit_tunnel', { confirm: true, tunnel: '111', note: '改个备注' }));

  assert.ok(out.changed, '应当报告已改动');
  assert.deepEqual(box.read().auto_start_tunnels, [111],
    '编辑后必须把该隧道挂回 auto_start，否则服务重启会把它弄下线');
});

test('edit_tunnel 对已在 auto_start 的隧道不应重复添加', async () => {
  const box = sandbox({ auto_start_tunnels: [111] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/edit': {} });

  await CALL('edit_tunnel', { confirm: true, tunnel: '111', note: 'n' });
  assert.deepEqual(box.read().auto_start_tunnels, [111], '不应出现重复 id');
});

test('edit_tunnel 不应把别的隧道弄丢或弄重复', async () => {
  const box = sandbox({ auto_start_tunnels: [111, 222] });
  stubFetch({
    '/v4/tunnels': [tunnel(), tunnel({ id: 222, name: 'b2' })],
    '/v4/tunnel/edit': {},
  });

  await CALL('edit_tunnel', { confirm: true, tunnel: '111', note: 'n' });
  const afterIds = box.read().auto_start_tunnels;
  assert.ok(afterIds.includes(111), '目标隧道必须在里面');
  assert.equal(afterIds.filter((x) => x === 222).length, 1, '222 不能重复、不能丢');
});

test('edit_tunnel 失败时应回滚 auto_start 到原状', async () => {
  const box = sandbox({ auto_start_tunnels: [111, 222] });
  stubFetch({
    '/v4/tunnels': [tunnel(), tunnel({ id: 222, name: 'b2' })],
    '/v4/tunnel/edit': () => new Response(
      JSON.stringify({ code: 500, msg: '云端炸了' }), { status: 200 }),
  });

  const out = payloadOf(await CALL('edit_tunnel', { confirm: true, tunnel: '111', note: 'n' }));
  assert.match(out.error, /修改配置失败/);
  assert.deepEqual(box.read().auto_start_tunnels, [111, 222], '失败后应恢复原状');
});

/* ────────────── confirm 闸门 ────────────── */

const WRITE_TOOLS = [
  'create_tunnel', 'edit_tunnel', 'delete_tunnel',
  'start_tunnel', 'stop_tunnel', 'restart_service', 'set_auto_start',
];

for (const name of WRITE_TOOLS) {
  test(`${name} 无 confirm 必须拒绝，且不产生任何网络请求`, async () => {
    sandbox({ auto_start_tunnels: [] });
    const calls = stubFetch({});
    const out = payloadOf(await CALL(name, {
      tunnel: 111, name: 'abc', node: 9, local_ip: '127.0.0.1', local_port: 1,
    }));
    assert.equal(out.refused, true, `${name} 没有 confirm 时必须拒绝`);
    assert.equal(calls.length, 0, `${name} 被拒绝时不应发出任何请求`);
  });
}

test('confirm: "false"（字符串）不能当通过', async () => {
  sandbox({ auto_start_tunnels: [] });
  const calls = stubFetch({});
  const out = payloadOf(await CALL('restart_service', { confirm: 'false' }));
  assert.equal(out.refused, true, '字符串 "false" 不是 true，必须拒绝');
  assert.equal(calls.length, 0);
});

/* ────────────── resolveTunnel 四个分支 ────────────── */

test('resolveTunnel: id 命中', async () => {
  sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/delete': { deleted: [111], failed: [] } });
  const out = payloadOf(await CALL('delete_tunnel', { confirm: true, tunnel: '111', name: 'a1' }));
  assert.equal(out.deleted, true);
});

test('resolveTunnel: 名字唯一匹配', async () => {
  sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/delete': { deleted: [111], failed: [] } });
  const out = payloadOf(await CALL('delete_tunnel', { confirm: true, tunnel: 'a1', name: 'a1' }));
  assert.equal(out.deleted, true);
});

test('resolveTunnel: 同名多条时必须报错并列出候选', async () => {
  sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel({ id: 111, name: 'Alpha' }), tunnel({ id: 222, name: 'alpha' })] });
  const out = payloadOf(await CALL('delete_tunnel', { confirm: true, tunnel: 'alpha' }));
  assert.match(out.error, /匹配到多条/);
  assert.match(out.error, /111/);
  assert.match(out.error, /222/);
});

test('resolveTunnel: 找不到时列出全部隧道', async () => {
  sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel()] });
  const out = payloadOf(await CALL('delete_tunnel', { confirm: true, tunnel: 'zzz' }));
  assert.match(out.error, /找不到隧道/);
  assert.match(out.error, /111=a1/);
});

/* ────────────── delete_tunnel ────────────── */

test('delete_tunnel: 云端用字符串返回 deleted 时也要判定成功', async () => {
  sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/delete': { deleted: ['111'], failed: [] } });
  const out = payloadOf(await CALL('delete_tunnel', { confirm: true, tunnel: '111' }));
  assert.equal(out.deleted, true, 'deleted 里是 "111" 字符串时不应误判为失败');
});

test('delete_tunnel: 名字二次校验不匹配时必须在写操作前拒绝', async () => {
  const box = sandbox({ auto_start_tunnels: [111] });
  const calls = stubFetch({ '/v4/tunnels': [tunnel()] });
  const out = payloadOf(await CALL('delete_tunnel', { confirm: true, tunnel: '111', name: '错名字' }));
  assert.match(out.error, /名字不匹配/);
  assert.deepEqual(box.read().auto_start_tunnels, [111], '配置不应被改');
  assert.equal(calls.filter((c) => c.path.includes('delete')).length, 0, '不应调用删除接口');
});

test('delete_tunnel: 删除失败时应回滚 auto_start', async () => {
  const box = sandbox({ auto_start_tunnels: [111] });
  stubFetch({
    '/v4/tunnels': [tunnel()],
    '/v4/tunnel/delete': () => new Response(
      JSON.stringify({ code: 500, msg: '删不掉' }), { status: 200 }),
  });
  const out = payloadOf(await CALL('delete_tunnel', { confirm: true, tunnel: '111' }));
  assert.match(out.error, /删除失败/);
  assert.deepEqual(box.read().auto_start_tunnels, [111], '失败后应把隧道挂回去');
});

/* ────────────── 备份不互相覆盖 ────────────── */

test('同毫秒内连续备份不会互相覆盖', async () => {
  // backupConfig 不可直接导出，用一次写操作触发，检查 mcp-backups 里的文件数增长
  const { readdirSync } = await import('node:fs');
  sandbox({ auto_start_tunnels: [] });
  stubFetch({ '/v4/tunnels': [tunnel()], '/v4/tunnel/edit': {} });

  const bakDir = join(DIR, 'mcp-backups');
  const countNow = () => {
    try { return readdirSync(bakDir).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
  };
  const beforeCount = countNow();

  // 连续三次 edit，每次都走 detach→attach，产生多次备份
  for (let i = 0; i < 3; i++) {
    await CALL('edit_tunnel', { confirm: true, tunnel: '111', note: `n${i}` });
  }

  const afterCount = countNow();
  assert.ok(afterCount > beforeCount, `备份文件应增加，${beforeCount} -> ${afterCount}`);
  // 每次写操作至少丢一个备份，说明没有互相覆盖
  assert.ok(afterCount - beforeCount >= 2,
    `三次写操作应留下至少 2 个不同备份，实际只增了 ${afterCount - beforeCount} 个`);
});



test('apiRequest: HTTP 500 应抛错而不是当数据', async () => {
  sandbox({ auto_start_tunnels: [] });
  globalThis.fetch = async () => new Response('boom', { status: 500, statusText: 'Internal Server Error' });
  const out = payloadOf(await CALL('nodes', {}));
  assert.match(out.error, /HTTP 500/);
});

test('apiRequest: 非 JSON 响应应抛错', async () => {
  sandbox({ auto_start_tunnels: [] });
  globalThis.fetch = async () => new Response('<html>nope</html>', { status: 200 });
  const out = payloadOf(await CALL('nodes', {}));
  assert.match(out.error, /非 JSON/);
});

test('apiRequest: 云端 code>=400 应抛错', async () => {
  sandbox({ auto_start_tunnels: [] });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 403, msg: 'token 无效' }), { status: 200 });
  const out = payloadOf(await CALL('nodes', {}));
  assert.match(out.error, /云端拒绝/);
});

test('apiRequest: 网络异常应带出原始错误', async () => {
  sandbox({ auto_start_tunnels: [] });
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
  const out = payloadOf(await CALL('nodes', {}));
  assert.match(out.error, /ECONNREFUSED/);
});
