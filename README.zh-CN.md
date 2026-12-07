# sakurafrp-mcp

[English](README.md) | **简体中文**

SakuraFrp（樱花内网穿透 / NatSakura 反向代理服务）的 MCP（Model Context Protocol）服务器。零依赖，单文件，stdio 传输。

让 AI 助手直接管理你的 SakuraFrp 隧道：查流量与配额、浏览节点、创建/修改/删除隧道、控制本地启动器服务。

## 为什么需要它

SakuraFrp 的隧道配置只存在于云端控制台。想改一条隧道的本地端口，要么开网页点半天，要么手动敲 curl。这个 MCP 把这些操作变成 AI 可调用的结构化工具。

过程中踩到的几个坑，都已经在实现里处理掉了：

| 坑 | 表现 | 代码里的处理 |
|---|---|---|
| 在线改配置不生效 | `POST /v4/tunnel/edit` 返回 `{}`，云端字段也变了，但 frpc 仍跑旧配置 | `edit_tunnel` 强制「停 → 改 → 启 → 验证」四步 |
| `online: true` 会骗人 | 只说明 frpc 活着，不代表用上了新配置 | 验证必须看公网实际响应，不能只看云端字段 |
| `ids` 必须传字符串 | 传 `[12345678]` 会触发服务端 `ClassCastException` | 统一 `String(id)` |
| 单数/复数路径分工不同 | `/v4/tunnels` 创建，`/v4/tunnel/edit` 单条操作 | 按实际路径调用 |
| 本地 gRPC 的 `UpdateTunnel` 有副作用 | 会清空 `auto_start_tunnels`，隧道直接掉线 | 不暴露该能力 |

## 工具（12 个）

### 只读（5 个，无参数）

| 工具 | 参数 | 返回顶层字段 |
|---|---|---|
| `list_tunnels` | 无 | `count`、`quota{used,total}`、`tunnels[]`、`note` |
| `user_info` | 无 | `id`、`name`、`realnameLevel`、`speed`、`tunnelQuota`、`group{name,level,expiresAt}`、`traffic{usedBytes,totalBytes,usedGB,totalGB,usedPercent}` |
| `nodes` | 无 | `count`、`nodes[]` |
| `local_status` | 无 | `service{name,status,error}`、`processes{SakuraFrpService.exe[],SakuraLauncher.exe[],frpc.exe[]}`、`frpcConnections[]`、`nodeConnectionsEstablished`、`autoStartTunnels[]`、`webbuiPort`、`localChecks[]`、`tokenPresent`、`configPath` |
| `logs` | `limit`（数字，默认 60，范围 1–2000）、`tunnel`（字符串过滤） | `file`、`fileMtime`、`totalMatchingLines`、`returned`、`filter`、`lines[]` |

`tunnels[]` 每项字段：`id`、`name`、`node`、`type`、`local`（如 `127.0.0.1:28920`）、`remote`、`online`、`status`、`statusReason`、`note`、`nodeName`、`autoStart`。

关于 `user_info`：`group.expiresAt` 是**用户组到期时间**（启动器面板上显示的套餐到期日期），并不是一个独立的「VIP」字段。

### 写操作（7 个，全部需要 `confirm: true`）

| 工具 | 必填 | 可选 | 行为 |
|---|---|---|---|
| `create_tunnel` | `name`、`node`、`local_ip`、`local_port` | `type`（默认 `tcp`）、`remote`（留空自动分配）、`note`、`extra`、`start`（默认 true）、`confirm` | 创建隧道，默认创建后立即启动 |
| `edit_tunnel` | `tunnel`（id 或名） | `name`、`type`、`node`、`local_ip`、`local_port`、`remote`、`note`、`extra`、`confirm` | 严格四步：停 → 改 → 启 → 验证 |
| `delete_tunnel` | `tunnel`（id 或名） | `name`（二次校验）、`confirm` | 先停再删，失败自动回滚 |
| `start_tunnel` | `tunnel`（id 或名） | `confirm` | 加入 `auto_start_tunnels` 并重启服务 |
| `stop_tunnel` | `tunnel`（id 或名） | `confirm` | 移出 `auto_start_tunnels` 并重启服务；额外等约 3 秒再复查 |
| `restart_service` | — | `confirm` | 重启 Windows 服务 |
| `set_auto_start` | `tunnelIds`（数字数组） | `confirm` | 整体替换 `auto_start_tunnels` |

`name` 规则：3–20 字符，只能字母、数字、下划线。

**备份的边界**：只有改动 `auto_start_tunnels` 的写操作才会在执行前把 `config.json` 备份到同目录的 `mcp-backups/`。`create_tunnel` / `delete_tunnel` 改的是云端数据——本地备份恢复不了被删的隧道，只有 `auto_start_tunnels` 这一项可回滚。

## 安装

### 前置

- Node.js >= 18（用到内置 `fetch`）
- Windows 上已安装 [SakuraFrp 启动器](https://www.natfrp.com/)（提供 `SakuraFrpService`）
- SakuraFrp 账号的访问密钥（面板「用户信息 → 查看访问密钥」）

### 克隆

```bash
git clone https://github.com/arstoya/sakurafrp-mcp.git
cd sakurafrp-mcp
```

无需 `npm install`——零依赖。

### 接入 DeepSeek Harness

在 `cordis.patch.yml` 末尾追加：

```yaml
- insert:
    - id: mcp-sakurafrp
      name: '@deepseek-ai/dsh-mcp-client'
- id: mcp-sakurafrp
  disabled: false
  config:
    serverName: sakurafrp
    transport: stdio
    command: 'C:\Program Files\nodejs\node.exe'
    args:
      - 'D:\path\to\sakurafrp-mcp\server.mjs'
    toolCallTimeoutMs: 60000
    failOnStartupError: false
    reconnect:
      enabled: true
      initialDelayMs: 500
      maxDelayMs: 30000
      maxAttempts: 10
    env:
      SAKURA_CONFIG: 'C:\ProgramData\SakuraFrpService\config.json'
      SAKURA_LOG_DIR: 'C:\ProgramData\SakuraFrpService\Logs'
```

注意：`config` 是整体替换而不是深度合并——需要的键都要写全。

### Claude Desktop

`claude_desktop_config.json`：

```json
{
  "mcpServers": {
    "sakurafrp": {
      "command": "node",
      "args": ["D:\\path\\to\\sakurafrp-mcp\\server.mjs"],
      "env": {
        "SAKURA_CONFIG": "C:\\ProgramData\\SakuraFrpService\\config.json"
      }
    }
  }
}
```

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `SAKURA_CONFIG` | `C:\ProgramData\SakuraFrpService\config.json` | 启动器配置；token 从这里读 |
| `SAKURA_LOG_DIR` | `C:\ProgramData\SakuraFrpService\Logs` | 日志目录 |
| `SAKURA_SERVICE` | `SakuraFrpService` | Windows 服务名 |
| `SAKURA_PWSH` | 自动探测 | PowerShell 路径。探测顺序：`C:\Program Files\PowerShell\7\pwsh.exe` → `7-preview` → PATH 的 `pwsh` → `powershell.exe` |
| `SAKURA_API_BASE` | `https://api.natfrp.com/v4` | 云端 API 根 |
| `SAKURA_HTTP_TIMEOUT` | `15000` | 单次 HTTP 超时（毫秒） |
| `SAKURA_WAIT_ATTEMPTS` | `10` | edit / 启动后轮询云端状态的次数 |
| `SAKURA_WAIT_INTERVAL` | `2000` | 每次轮询间隔（毫秒）。默认合计约等 20 秒 |

**token 只从 `config.json` 读取——不会在任何地方存第二份。**

## 三个必须理解的技术要点

### 1. 改隧道配置必须先停再改再启

这是本项目最核心的一条知识。实测结果：

```
# 错：在线直接改
edit: local_port 28092 -> 28920
API 返回 {}
云端读回: local_port=28920, online=true     <- 看起来成功了
公网探测: HTTPS(28920) -> 000, HTTP(28092) -> 501   <- 根本没生效

# 对：停 → 改 → 启
1. 移出 auto_start_tunnels + Restart-Service -> online=false
2. edit
3. 加回 auto_start_tunnels + Restart-Service -> online=true
公网探测: HTTPS(28920) -> 200                     <- 真的能用
```

frpc 在进程启动时读配置。云端的 `edit` 只改数据库里的一行，不触发热重载。只有重启服务，frpc 才会用新配置重新拉起。

这就是 `edit_tunnel` 不走「在线改完就走」捷径的原因——那等于递给 AI 一个假的成功信号。

### 2. `online: true` 会骗人

它只说明 frpc 进程活着，不代表 frpc 用上了新配置。验证必须看公网实际响应（HTTP 200 还是 000），不能只看云端字段。

### 3. 端口陷阱

隧道的 `local_port` 可能指向**明文 HTTP**，也可能指向**自签 HTTPS**。樱花国内节点会拦截明文 HTTP（返回 `501 Not Implemented`，`Server: SakuraFrp`）。

如果你的服务本身说 HTTPS（比如 Jellyfin 的 8920），隧道必须指向那个 HTTPS 端口，而不是 8096。`local_status` 会自动探测——先试 http 再试 https——返回里的 `scheme` 字段说明命中了哪一个。

## 云端 API 速查

| 操作 | 端点 | 关键点 |
|---|---|---|
| 列出隧道 | `GET /v4/tunnels` | |
| 账户信息 | `GET /v4/user/info` | `traffic: [used, quota]` |
| 节点列表 | `GET /v4/nodes` | 返回 map，键是节点 id |
| 创建隧道 | `POST /v4/tunnels` | 必填 name/node/local_ip/local_port（`type` 默认 `tcp`） |
| 编辑隧道 | `POST /v4/tunnel/edit` | 整体覆盖语义 |
| 删除隧道 | `POST /v4/tunnel/delete` | body `{"ids":"<id>"}`——**字符串不是数组** |

单数路径（`/v4/tunnel/*`）是单条操作，复数（`/v4/tunnels`）是集合操作。搞混会一路 404。

## 协议细节（关键消息，部分）

本地命名管道 `\\.\pipe\SakuraFrpService3` 走 HTTP/2 上的 gRPC，但**服务端没有注册反射**。从二进制里还原出的关键消息（部分——`ServiceConfig`、`TunnelAuthRequest` 和 `Empty` 被服务引用，但不在这里复现）：

```protobuf
service NatfrpService {          // 路径 /NatfrpService/<Method>
  rpc UpdateTunnel(TunnelUpdate) returns (TunnelUpdate);
  rpc UpdateConfig(ServiceConfig) returns (Empty);
  rpc AuthTunnel(TunnelAuthRequest) returns (Empty);
  rpc ReloadTunnels(Empty) returns (Empty);
}

message Tunnel {
  int64  id         = 1;
  int32  node       = 2;
  string name       = 3;
  string type       = 4;
  string note       = 5;
  string extra      = 6;
  int32  status     = 7;
  bool   enabled    = 8;
  State  state      = 9;   // IDLE/STARTED/RUNNING/STOPPING/CRASHED
  string local_ip   = 10;
  int32  local_port = 11;
  string remote     = 12;
  int32  frpc_state = 13;
}

message TunnelUpdate {
  Action action = 1;  // Unknown=0 Add=1 Update=2 Delete=3 Clear=4 Edit=5
  Tunnel tunnel = 2;
}
```

**警告**：`UpdateTunnel(action=Update)` 只改本地设计态、不推云端，而且会**清空 `config.json` 里的 `auto_start_tunnels`**，导致所有隧道掉线。本项目不暴露这个能力。

## 测试与 CI

73 个测试，0 失败，零网络请求：

- `test/unit.test.mjs`（18）——纯逻辑：工具注册完整性、隧道名规则、云端 payload 形状、时间戳精度、schema 自洽性（递归校验，含数组项）
- `test/protocol.test.mjs`（16）——JSON-RPC 分发：initialize / tools/list / 错误码 / 通知不产生响应 / 版本协商 / 写工具的 confirm 闸门
- `test/write.test.mjs`（24）——写路径：用临时目录配置 + stub `fetch` + 假服务名（`SAKURA_SERVICE=__NoSuchServiceForTest__`）隔离，**绝不碰真实配置和服务**。覆盖 edit 的停→改→启回滚、delete 回滚与 name 二次校验、`resolveTunnel` 全部四个分支、`apiRequest` 四条错误路径、备份冲突抵抗
- `test/reliability.test.mjs`（15）——可靠性回归：服务重启失败必须变成错误而不是静默成功、失败后 config 回滚、`edit_tunnel` 中途失败仍保住 `steps` 与备份路径、`probeEndpoint` 不会因响应流错误崩进程、并发写串行化不互相覆盖、`create_tunnel` 的 `autoStarted` 看结果不看入参、`config.json` 原子写与缩进保留

npm scripts：`start` = `node server.mjs`，`test` = `node --test` 显式列出四个文件，`check` = `node --check server.mjs`。显式列文件是因为 `node --test` 在 Node 18/20 上不展开 glob。

**测试安全阀**：`writeConfig()` 会检查当前是否处于测试环境；若检测到（`NODE_TEST_CONTEXT` 存在、`SAKURA_TEST_NO_RESTART=1`、或入口是 `.test.mjs`）而 `SAKURA_CONFIG` 又指向临时目录之外，直接抛错拒绝写入。这条是为一类事故加保险——测试或临时脚本忘了设 `SAKURA_CONFIG` 时，会直接改到真实的 `config.json`。

CI 跑在 GitHub Actions 上，Node 18/20/22 × Ubuntu/Windows 共六种组合。另有一个独立的 `guard` job，拒绝包含硬编码 token 或真实账号/隧道 id 的提交（同样扫描 `.md`，排除测试目录和 workflow 本身）。

## 开发

```bash
npm test             # 跑全部 73 个测试（零网络，不碰真实服务）
npm run check        # 语法检查
npm start            # 直接以 stdio 模式运行
```

改完 `server.mjs` 后，正在跑的 MCP 子进程里还是旧代码。在 DSH 里：

```
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=false
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=true
```

无需重启整个宿主。

## 已知限制

- **仅 Windows。** `restart_service` 依赖 PowerShell 的 `Restart-Service`，默认配置路径也是 Windows 的。在其它平台上服务控制工具会响亮地报错，而不是静默失败。
- **`edit_tunnel` 会中断隧道。** 它必须先停再改，而且同服务下的其他隧道也会短暂中断，因为服务是整体重启的。
- **备份不自动清理。** 每次改动 `auto_start_tunnels` 的写操作都会在 `mcp-backups/` 里留一个 `config.json` 快照，需要手动清理。

## 许可

MIT
