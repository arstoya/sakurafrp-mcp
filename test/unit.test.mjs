/**
 * 纯逻辑单元测试 —— 不发网络请求、不碰真实服务、不改配置。
 * 跑法：node --test test/
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TOOLS,
  TOOL_MAP,
  slim,
  TUNNEL_NAME_RE,
  toCloudPayload,
  ts,
} from '../server.mjs';

/* ────────────────────────── 工具注册完整性 ────────────────────────── */

test('工具数量与名称集合符合预期', () => {
  const names = TOOLS.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'create_tunnel',
    'delete_tunnel',
    'edit_tunnel',
    'list_tunnels',
    'local_status',
    'logs',
    'nodes',
    'restart_service',
    'set_auto_start',
    'start_tunnel',
    'stop_tunnel',
    'user_info',
  ]);
});

test('每个工具都有可用的 inputSchema 和 handler', () => {
  for (const t of TOOLS) {
    assert.equal(typeof t.name, 'string');
    assert.ok(t.name.length > 0, `${t.name} 缺少名称`);
    assert.equal(typeof t.description, 'string', `${t.name} 缺少描述`);
    assert.ok(t.description.length > 10, `${t.name} 描述过短`);
    assert.equal(t.inputSchema.type, 'object', `${t.name} 的 inputSchema 必须是 object`);
    assert.equal(typeof t.handler, 'function', `${t.name} 缺少 handler`);
  }
});

test('写操作工具都声明了 confirm 参数', () => {
  const writeTools = [
    'create_tunnel',
    'edit_tunnel',
    'delete_tunnel',
    'start_tunnel',
    'stop_tunnel',
    'restart_service',
    'set_auto_start',
  ];
  for (const name of writeTools) {
    const t = TOOL_MAP.get(name);
    assert.ok(t, `${name} 未注册`);
    assert.ok(
      t.inputSchema.properties && 'confirm' in t.inputSchema.properties,
      `${name} 是写操作，必须声明 confirm 参数`,
    );
  }
});

test('只读工具不声明 confirm 参数', () => {
  // 从 TOOL_MAP 反查，不硬编码清单 —— 之前漏了 logs
  const readOnly = TOOLS.filter((t) => !('confirm' in (t.inputSchema.properties || {})));
  assert.ok(readOnly.length > 0, '应当存在只读工具');
  for (const t of readOnly) {
    assert.ok(
      !('confirm' in (t.inputSchema.properties || {})),
      `${t.name} 是只读工具，不应有 confirm`,
    );
  }
  // 几个明确必须只读的
  for (const name of ['list_tunnels', 'user_info', 'nodes', 'local_status', 'logs']) {
    const t = TOOL_MAP.get(name);
    assert.ok(t, `${name} 未注册`);
    assert.ok(
      !('confirm' in (t.inputSchema.properties || {})),
      `${name} 是只读工具，不应有 confirm`,
    );
  }
});

test('工具名唯一', () => {
  const names = TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, '存在重复的工具名');
});

test('写工具清单与「声明了 confirm 的工具」一致', () => {
  // 防止新增写工具时忘了同步测试里的硬编码清单
  const withConfirm = TOOLS
    .filter((t) => 'confirm' in (t.inputSchema.properties || {}))
    .map((t) => t.name)
    .sort();
  assert.deepEqual(withConfirm, [
    'create_tunnel',
    'delete_tunnel',
    'edit_tunnel',
    'restart_service',
    'set_auto_start',
    'start_tunnel',
    'stop_tunnel',
  ]);
});

/* ────────────────────────── 隧道名规则 ────────────────────────── */

test('隧道名规则接受合法输入', () => {
  for (const ok of ['abc', 'a_b_c', 'Tunnel01', 'a'.repeat(20)]) {
    assert.ok(TUNNEL_NAME_RE.test(ok), `${ok} 应被接受`);
  }
});

test('隧道名规则拒绝非法输入', () => {
  const bad = [
    'ab',              // 太短
    'a'.repeat(21),    // 太长
    'has space',       // 空格
    'has-dash',        // 连字符
    '中文名字',         // 非 ASCII
    '',                // 空
    'a.b',             // 点
  ];
  for (const b of bad) {
    assert.ok(!TUNNEL_NAME_RE.test(b), `${JSON.stringify(b)} 应被拒绝`);
  }
});

/* ────────────────────────── 云端 payload 形状 ────────────────────────── */

test('toCloudPayload 保留全部必需字段', () => {
  const input = {
    id: 123,
    name: 'demo',
    type: 'tcp',
    node: 47,
    local_ip: '127.0.0.1',
    local_port: 8080,
    remote: '12345',
    note: 'n',
    extra: 'e',
  };
  assert.deepEqual(toCloudPayload(input), input);
});

test('toCloudPayload 把 null/undefined 的 remote 归一成空串', () => {
  const p = toCloudPayload({
    id: 1, name: 'x', type: 'tcp', node: 1, local_ip: '1.1.1.1', local_port: 1,
  });
  assert.equal(p.remote, '', 'remote 缺失时应为空串（云端靠这个自动分配端口）');
  assert.equal(p.note, '');
  assert.equal(p.extra, '');
});

test('toCloudPayload 创建场景不带 id', () => {
  const p = toCloudPayload({
    name: 'x', type: 'tcp', node: 1, local_ip: '1.1.1.1', local_port: 1,
  });
  assert.ok(!('id' in p), '创建时不应包含 id 字段');
});

test('toCloudPayload 把数字 remote 转成字符串', () => {
  const p = toCloudPayload({
    id: 1, name: 'x', type: 'tcp', node: 1, local_ip: '1.1.1.1', local_port: 1, remote: 8080,
  });
  assert.equal(typeof p.remote, 'string');
  assert.equal(p.remote, '8080');
});

/* ────────────────────────── 隧道摘要 ────────────────────────── */

test('slim 产出稳定的摘要形状', () => {
  const t = slim({
    id: 10000001,
    name: 'demo_tcp',
    node: 47,
    type: 'tcp',
    local_ip: '127.0.0.1',
    local_port: 28920,
    remote: '18920',
    online: true,
    status: 0,
    status_reason: null,
    note: '',
  });
  assert.deepEqual(t, {
    id: 10000001,
    name: 'demo_tcp',
    node: 47,
    type: 'tcp',
    local: '127.0.0.1:28920',
    remote: '18920',
    online: true,
    status: 0,
    statusReason: null,
    note: '',
  });
});

test('slim 对缺失 note 给出空串而不是 undefined', () => {
  const t = slim({ id: 1, name: 'a', node: 1, type: 'tcp', local_ip: 'h', local_port: 1, remote: '2', online: false, status: 0 });
  assert.equal(t.note, '');
  assert.equal(t.statusReason, null);
});

/* ────────────────────────── 备份时间戳 ────────────────────────── */

test('ts() 产出带毫秒、可在同一秒内区分的文件名', () => {
  const a = ts();
  assert.match(a, /^\d{8}-\d{6}-\d{3}$/, `时间戳格式不对: ${a}`);
});

test('ts() 连续调用不会退化成秒级精度', async () => {
  // 注意这条测的是什么：它防的是 ts() 掉回秒级精度（那样 5 次跨 8ms 全同）。
  // 它**不**证明"同毫秒内可区分" —— 紧循环下 10 次只有 1-2 个唯一值，
  // 同毫秒碰撞由 backupConfig 的 _backupSeq 兜底，那条另有测试。
  const seen = new Set();
  for (let i = 0; i < 5; i++) {
    seen.add(ts());
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.equal(seen.size, 5, `5 次跨 8ms 的调用应产生 5 个不同时间戳，实际 ${seen.size} 个`);
});

/* ────────────────────────── schema 自洽性 ────────────────────────── */

test('每个工具声明的 required 字段都真实存在于 properties 里', () => {
  for (const t of TOOLS) {
    const req = t.inputSchema.required || [];
    for (const k of req) {
      assert.ok(
        k in t.inputSchema.properties,
        `${t.name}: required 里的 "${k}" 不在 properties 中`,
      );
    }
  }
});

test('schema 里所有 property（含数组元素）都写了 description', () => {
  // 递归检查，之前只看第一层，导致 set_auto_start.tunnelIds.items 的缺失漏了过去
  const offenders = [];
  const walk = (schema, path) => {
    if (!schema || typeof schema !== 'object') return;
    if (schema.type === 'object' || schema.properties) {
      for (const [k, v] of Object.entries(schema.properties || {})) {
        if (!v.description) offenders.push(`${path}.${k}`);
        walk(v, `${path}.${k}`);
      }
    }
    if (schema.items) walk(schema.items, `${path}[]`);
  };
  for (const t of TOOLS) walk(t.inputSchema, t.name);
  assert.deepEqual(offenders, [], `这些字段缺少 description: ${offenders.join(', ')}`);
});
