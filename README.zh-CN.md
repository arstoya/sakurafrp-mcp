# sakurafrp-mcp

[English](README.md) | **简体中文**

SakuraFrp（樱花内网穿透）的 MCP 服务器。零依赖，单文件，stdio 传输。

让 AI 直接管理你的 SakuraFrp 隧道：查流量、看节点、创建/修改/删除隧道、启停本地服务。

## 为什么需要它

SakuraFrp 的隧道配置只存在于云端控制台。想改一条隧道的本地端口，要么开网页点半天，要么手动敲 curl。这个 MCP 把这些操作变成 AI 可调用的结构化工具。

过程中踩到的几个坑，都已经在实现里处理掉了：

| 坑 | 表现 | 代码里的处理 |
|---|---|---|
| 在线改配置不生效 | `POST /v4/tunnel/edit` 返回 `{}`，云端字段也变了，但 frpc 仍跑旧配置 | `edit_tunnel` 强制「停 → 改 → 启 → 验证」四步 |
| `online: true` 会骗人 | 只说明 frpc 活着，不代表用上了新配置 | 验证必须看公网实际响应，不能只看云端字段 |
| `ids` 必须传字符串 | 传 `[12345678]` 触发服务端 `ClassCastException` | 统一 `String(id)` |
| 单数/复数路径分工不同 | `/v4/tunnels` 创建，`/v4/tunnel/edit` 单条操作 | 按实际路径调用 |
| 本地 gRPC 的 `UpdateTunnel` 有副作用 | 会清空 `auto_start_tunnels`，隧道直接掉线 | 不暴露该能力 |

## 工具（12 个）

### 只读

| 工具 | 说明 |
|---|---|
| `list_tunnels` | 隧道列表：id/name/node/节点名/type/本地/远端/在线状态/是否自启 |
| `user_info` | 流量用量与配额、限速、隧道数配额、实名等级、用户组到期时间 |
| `nodes` | 全部可用节点，含 host 与说明 |
| `local_status` | 三进程存活、frpc 的 TCP 连接、`auto_start_tunnels`、本地端口探测（自动识别 http/https） |
| `logs` | 启动器日志尾部（默认 60 行，上限 2000），可按隧道名过滤。只读最新一个日志文件 |

### 写操作（全部需要 `confirm: true`）

| 工具 | 说明 |
|---|---|
| `create_tunnel` | 新建隧道。`name` 3-20 字符仅字母数字下划线，`remote` 留空自动分配 |
| `edit_tunnel` | 修改隧道。严格四步：停 → 改 → 启 → 验证 |
| `delete_tunnel` | 删除隧道。先停再删，失败自动回滚，可传 `name` 二次校验 |
| `start_tunnel` | 启动隧道（加入 `auto_start_tunnels` 并重启服务） |
| `stop_tunnel` | 停止隧道。服务重启后会额外等待约 3 秒再复查云端状态 |
| `restart_service` | 重启 `SakuraFrpService` |
| `set_auto_start` | 整体替换 `auto_start_tunnels` |

所有改动 `auto_start_tunnels` 的写操作会在执行前把 `config.json` 备份到同目录的 `mcp-backups/`。注意 `create_tunnel` / `delete_tunnel` 改的是云端数据——本地备份恢复不了被删的隧道，只有 `auto_start_tunnels` 这一项可回滚。

## 安装

### 前置

- Node.js >= 18（用到内置 `fetch`）
- Windows 上已安装 [SakuraFrp 启动器](https://www.natfrp.com/)（提供 `SakuraFrpService`）
- SakuraFrp 账号的访问密钥（在面板「用户信息 → 查看访问密钥」）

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

注意：`config` 是**整块替换**而非深合并，键要写全。

### 接入 Claude Desktop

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
| `SAKURA_CONFIG` | `C:\ProgramData\SakuraFrpService\config.json` | 启动器配置，token 从这里读 |
| `SAKURA_LOG_DIR` | `C:\ProgramData\SakuraFrpService\Logs` | 日志目录 |
| `SAKURA_SERVICE` | `SakuraFrpService` | Windows 服务名 |
| `SAKURA_PWSH` | 自动探测 | PowerShell 可执行文件路径。默认顺序：`C:\Program Files\PowerShell\7\pwsh.exe` → `7-preview` → PATH 里的 `pwsh` → `powershell.exe` |
| `SAKURA_API_BASE` | `https://api.natfrp.com/v4` | 云端 API 根地址 |
| `SAKURA_HTTP_TIMEOUT` | `15000` | 单次 HTTP 超时（毫秒） |

**token 只从 `config.json` 读取，不落第二份副本。**

## 为什么改配置要先停隧道

这是本项目最重要的知识。实测记录：

```
# ❌ 在线直接改
edit: local_port 28092 → 28920
接口返回 {}
云端读回: local_port=28920, online=true     ← 看起来成功了
公网实测: HTTPS(28920) → 000, HTTP(28092) → 501   ← 完全没生效

# ✅ 先停后改再启
1. 移出 auto_start_tunnels + Restart-Service → online=false
2. edit
3. 加回 auto_start_tunnels + Restart-Service → online=true
公网实测: HTTPS(28920) → 200                     ← 真正生效
```

frpc 的配置在进程启动时读入，云端 `edit` 只改数据库记录，不触发热重载。必须让服务重启拉起 frpc 才会读新配置。

所以 `edit_tunnel` 不接受「只改不重启」，那条捷径会让 AI 拿到假的成功信号。

## 一个容易踩的端口陷阱

隧道的 `local_port` 指向的可能是**明文 HTTP**，也可能是**自签 HTTPS**。樱花国内节点会拦截明文 HTTP（返回 `501 Not Implemented`，`Server: SakuraFrp`）。

如果你的服务是 HTTPS（比如 Jellyfin 的 8920），隧道必须指向那个 HTTPS 端口，不能指向 8096。`local_status` 会自动先试 http 再试 https，返回里的 `scheme` 字段告诉你实际命中了哪个。

## 协议细节（供二次开发）

本地命名管道 `\\.\pipe\SakuraFrpService3` 是 gRPC over HTTP/2，但 **server reflection 未注册**。从二进制提取出的关键消息（不完整——`ServiceConfig`、`TunnelAuthRequest` 与 `Empty` 被服务引用但这里没有完整复现）：

```protobuf
service NatfrpService {          // 路径 /NatfrpService/<Method>
  rpc UpdateTunnel(TunnelUpdate) returns (TunnelUpdate);
  rpc UpdateConfig(ServiceConfig) returns (Empty);
  rpc AuthTunnel(TunnelAuthRequest) returns (Empty);
  rpc ReloadTunnels(Empty) returns (Empty);
  // ...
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

**警告**：`UpdateTunnel(action=Update)` 只改本地设计态、不推云端，而且会**清空 `config.json` 的 `auto_start_tunnels`**，导致所有隧道掉线。本项目不暴露这个能力。

## 云端 API 速查

| 操作 | 端点 | 关键点 |
|---|---|---|
| 列出隧道 | `GET /v4/tunnels` | |
| 账户信息 | `GET /v4/user/info` | `traffic: [used, quota]` |
| 节点列表 | `GET /v4/nodes` | 返回 map，键是节点 id |
| 创建隧道 | `POST /v4/tunnels` | 必填 name/node/local_ip/local_port（`type` 缺省为 `tcp`） |
| 编辑隧道 | `POST /v4/tunnel/edit` | 整体覆盖语义 |
| 删除隧道 | `POST /v4/tunnel/delete` | body `{"ids":"<id>"}`，**字符串不是数组** |

单数路径（`/v4/tunnel/*`）是单条操作，复数（`/v4/tunnels`）是集合操作。搞混会一路 404。

## 开发

```bash
npm test             # 跑全部测试（58 个，零网络请求、不碰真实服务）
npm run check        # 语法检查
npm start            # 直接跑，stdio 模式
```

测试分三层：

- `test/unit.test.mjs`（18 个）—— 纯逻辑：工具注册完整性、隧道名规则、云端 payload 形状、时间戳精度、schema 自洽性（递归检查含数组元素）
- `test/protocol.test.mjs`（16 个）—— JSON-RPC 分发：initialize / tools/list / 错误码 / 通知不回包 / 版本协商 / 写操作的 confirm 闸门
- `test/write.test.mjs`（24 个）—— 写操作：用临时目录 + stub fetch + 假服务名（`__NoSuchServiceForTest__`）隔离，**不碰真实配置或服务**。覆盖 edit 的停改启回滚、delete 的回滚与名字二次校验、resolveTunnel 四分支、apiRequest 四种错误、备份不互相覆盖

CI 在 GitHub Actions 上跑 Node 18/20/22 × Ubuntu/Windows 六种组合，另有一个 `guard` job 拒绝提交里出现硬编码 token 或真实账号/隧道 id（扫 `.md`，排除 test 目录和 workflow 自身）。

改了 `server.mjs` 之后，运行中的 MCP 子进程还是旧代码。在 DSH 里用：

```
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=false
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=true
```

不需要重启整个宿主。

## 已知限制

- **Windows only**。`restart_service` 依赖 PowerShell 的 `Restart-Service`，配置默认路径也是 Windows 的。非 Windows 上调用服务控制类工具会明确报错而不是静默失败。
- **`edit_tunnel` 会中断隧道**。因为它必须先停再启。改一条隧道时，同一服务下的其他隧道也会随之短暂中断（服务是整体重启的）。
- **备份不自动清理**。每次改动 `auto_start_tunnels` 的写操作都会在 `mcp-backups/` 留一个 `config.json` 快照，需要手动清理。

## 许可

MIT
