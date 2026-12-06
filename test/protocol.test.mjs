/**
 * 协议层测试 —— 验证 JSON-RPC 分发逻辑。
 * 通过临时劫持 process.stdout 捕获响应，不发真实网络请求。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handle, TOOLS } from '../server.mjs';

/** 捕获一次 handle() 产生的 stdout 输出 */
async function call(msg) {
  const chunks = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
    return true;
  };
  try {
    await handle(msg);
  } finally {
    process.stdout.write = orig;
  }
  const text = chunks.join('');
  return text ? JSON.parse(text.trim()) : null;
}

test('initialize 返回协议版本与服务器信息', async () => {
  const res = await call({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } },
  });
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 1);
  assert.equal(res.result.protocolVersion, '2024-11-05');
  assert.equal(res.result.serverInfo.name, 'sakurafrp');
  assert.ok(res.result.capabilities.tools, '必须声明 tools 能力');
});

test('initialize 在客户端未给版本时回落到默认版本', async () => {
  const res = await call({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.equal(res.result.protocolVersion, '2024-11-05');
});

test('tools/list 返回全部工具且带 schema', async () => {
  const res = await call({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(res.result.tools.length, TOOLS.length);
  for (const t of res.result.tools) {
    assert.ok(t.name);
    assert.ok(t.description);
    assert.equal(t.inputSchema.type, 'object');
  }
});

test('notifications/initialized 不产生响应', async () => {
  const res = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(res, null, '通知类消息不应有响应');
});

test('ping 返回空结果', async () => {
  const res = await call({ jsonrpc: '2.0', id: 4, method: 'ping' });
  assert.deepEqual(res.result, {});
});

test('未知方法返回 -32601', async () => {
  const res = await call({ jsonrpc: '2.0', id: 5, method: 'nonexistent/method' });
  assert.equal(res.error.code, -32601);
  assert.match(res.error.message, /不支持的方法/);
});

test('未知工具返回 -32602', async () => {
  const res = await call({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'no_such_tool', arguments: {} },
  });
  assert.equal(res.error.code, -32602);
  assert.match(res.error.message, /未知工具/);
});

test('写操作缺少 confirm 时返回 refused 而不是执行', async () => {
  const res = await call({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'restart_service', arguments: {} },
  });
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.refused, true, '没有 confirm 必须拒绝');
  assert.ok(payload.reason.includes('confirm'), '拒绝理由应说明需要 confirm');
});

test('resources/list 与 prompts/list 返回空列表', async () => {
  const r1 = await call({ jsonrpc: '2.0', id: 8, method: 'resources/list' });
  assert.deepEqual(r1.result.resources, []);
  const r2 = await call({ jsonrpc: '2.0', id: 9, method: 'prompts/list' });
  assert.deepEqual(r2.result.prompts, []);
});

test('响应始终带 jsonrpc 2.0 与对应 id', async () => {
  const res = await call({ jsonrpc: '2.0', id: 'string-id', method: 'ping' });
  assert.equal(res.jsonrpc, '2.0');
  assert.equal(res.id, 'string-id');
});

/* ────────────── JSON-RPC 通知语义 ────────────── */

test('无 id 的 initialize 不应回包（JSON-RPC 通知）', async () => {
  const res = await call({ jsonrpc: '2.0', method: 'initialize', params: {} });
  assert.equal(res, null, '没有 id 的消息是通知，不应产生响应');
});

test('无 id 的未知方法不应回包', async () => {
  const res = await call({ jsonrpc: '2.0', method: 'bogus/method' });
  assert.equal(res, null);
});

test('id 为 null 时不应回包', async () => {
  const res = await call({ jsonrpc: '2.0', id: null, method: 'bogus/method' });
  assert.equal(res, null, 'id:null 不该回包，严格客户端会错配');
});

test('数字 id 0（falsy）必须正常回包', async () => {
  const res = await call({ jsonrpc: '2.0', id: 0, method: 'ping' });
  assert.ok(res, 'id:0 是合法 id，必须回包');
  assert.equal(res.id, 0);
  assert.deepEqual(res.result, {});
});

/* ────────────── 协议版本协商 ────────────── */

test('不认识的 protocolVersion 应回落到自己支持的版本', async () => {
  const res = await call({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '9999-99-99' },
  });
  assert.equal(res.result.protocolVersion, '2024-11-05',
    '不认识的版本应回落，不应原样回显（假装支持）');
});

test('认识 2024-11-05 时原样返回', async () => {
  const res = await call({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  assert.equal(res.result.protocolVersion, '2024-11-05');
});
