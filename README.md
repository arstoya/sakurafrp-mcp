# sakurafrp-mcp

**English** | [简体中文](README.zh-CN.md)

An MCP server for SakuraFrp (樱花内网穿透 / Sakura Frp reverse proxy). Zero dependencies, single file, stdio transport.

Lets an AI manage your SakuraFrp tunnels directly: check traffic, browse nodes, create/edit/delete tunnels, and control the local launcher service.

## Why this exists

SakuraFrp tunnel configuration lives only in the cloud console. Changing a tunnel's local port means either clicking through the web UI or hand-writing curl commands. This MCP turns those operations into structured tools an AI can call.

Several non-obvious gotchas, all handled in the implementation:

| Gotcha | Symptom | How it's handled |
|---|---|---|
| Editing online doesn't take effect | `POST /v4/tunnel/edit` returns `{}`, cloud fields change, but frpc keeps running the old config | `edit_tunnel` forces stop → edit → start → verify |
| `online: true` lies | Only means frpc is alive, not that it picked up the new config | Verification looks at real public responses, not cloud fields |
| `ids` must be a string | Passing `[12345678]` triggers a server-side `ClassCastException` | Always `String(id)` |
| Singular vs plural paths differ | `/v4/tunnels` creates, `/v4/tunnel/edit` operates on one | Calls the actual paths |
| Local gRPC `UpdateTunnel` has side effects | It wipes `auto_start_tunnels` and drops every tunnel | Not exposed |

## Tools (12)

### Read-only

| Tool | Description |
|---|---|
| `list_tunnels` | Tunnels: id/name/node/node-name/type/local/remote/online/auto-start |
| `user_info` | Traffic usage and quota, speed limit, tunnel quota, realname level, group expiry |
| `nodes` | All available nodes with host and description |
| `local_status` | Liveness of the three processes (SakuraFrpService / SakuraLauncher / frpc), frpc TCP connections, `auto_start_tunnels`, local port probes (auto-detects http/https) |
| `logs` | Tail of the launcher log (default 60 lines, max 2000), filterable by tunnel name. Reads the newest log file only. |

### Write operations (all require `confirm: true`)

| Tool | Description |
|---|---|
| `create_tunnel` | Create a tunnel. `name` must be 3-20 chars of letters/digits/underscore; empty `remote` auto-allocates |
| `edit_tunnel` | Modify a tunnel. Strictly four steps: stop → edit → start → verify |
| `delete_tunnel` | Delete a tunnel. Stops first, auto-rolls back on failure, optional `name` cross-check |
| `start_tunnel` | Start a tunnel (adds to `auto_start_tunnels` + restarts service) |
| `stop_tunnel` | Stop a tunnel. Blocks roughly 3 s extra to re-check cloud state after the service restart. |
| `restart_service` | Restart `SakuraFrpService` |
| `set_auto_start` | Replace `auto_start_tunnels` wholesale |

Every write operation that touches `auto_start_tunnels` backs up `config.json` to `mcp-backups/` beside it before executing. Note that `create_tunnel` / `delete_tunnel` change cloud-side data — a local `config.json` backup cannot restore a deleted tunnel; only the `auto_start_tunnels` entry is recoverable.

## Installation

### Requirements

- Node.js >= 18 (uses built-in `fetch`)
- [SakuraFrp Launcher](https://www.natfrp.com/) installed on Windows (provides `SakuraFrpService`)
- A SakuraFrp access key (panel → user info → view access key)

### Clone

```bash
git clone https://github.com/arstoya/sakurafrp-mcp.git
cd sakurafrp-mcp
```

No `npm install` needed — zero dependencies.

### DeepSeek Harness

Append to `cordis.patch.yml`:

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

Note: `config` is replaced wholesale, not deep-merged — include every key you need.

### Claude Desktop

`claude_desktop_config.json`:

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

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `SAKURA_CONFIG` | `C:\ProgramData\SakuraFrpService\config.json` | Launcher config; token is read from here |
| `SAKURA_LOG_DIR` | `C:\ProgramData\SakuraFrpService\Logs` | Log directory |
| `SAKURA_SERVICE` | `SakuraFrpService` | Windows service name |
| `SAKURA_PWSH` | auto-detected | PowerShell executable. Default order: `C:\Program Files\PowerShell\7\pwsh.exe` → `7-preview` → `pwsh` on PATH → `powershell.exe` |
| `SAKURA_API_BASE` | `https://api.natfrp.com/v4` | Cloud API base |
| `SAKURA_HTTP_TIMEOUT` | `15000` | Per-request timeout in ms |

**The token is read from `config.json` only — no second copy is stored anywhere.**

## Why config changes require stopping the tunnel first

This is the most important piece of knowledge in this project. Measured results:

```
# BAD: edit while running
edit: local_port 28092 -> 28920
API returns {}
Cloud reads back: local_port=28920, online=true     <- looks successful
Public probe: HTTPS(28920) -> 000, HTTP(28092) -> 501   <- did not take effect at all

# GOOD: stop, edit, start
1. Remove from auto_start_tunnels + Restart-Service -> online=false
2. edit
3. Add back to auto_start_tunnels + Restart-Service -> online=true
Public probe: HTTPS(28920) -> 200                     <- actually works
```

frpc reads its config at process start. The cloud `edit` only updates a database row; it does not hot-reload. Only restarting the service re-launches frpc with the new config.

That's why `edit_tunnel` refuses the "edit without restart" shortcut — it would hand the AI a false success signal.

## A sharp port trap

A tunnel's `local_port` may point at **plain HTTP** or at **self-signed HTTPS**. SakuraFrp's mainland China nodes intercept plain HTTP (returning `501 Not Implemented` with `Server: SakuraFrp`).

If your service speaks HTTPS (Jellyfin's 8920, for instance), the tunnel must target that HTTPS port, not 8096. `local_status` tries http then https automatically and reports which one hit in the `scheme` field.

## Protocol details (for further development)

The local named pipe `\\.\pipe\SakuraFrpService3` speaks gRPC over HTTP/2, but **server reflection is not registered**. Key messages recovered from the binary (partial — `ServiceConfig`, `TunnelAuthRequest` and `Empty` are referenced by the service but not reproduced here):

```protobuf
service NatfrpService {          // path /NatfrpService/<Method>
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

**Warning**: `UpdateTunnel(action=Update)` only mutates local design state, does not push to the cloud, and **wipes `auto_start_tunnels` from `config.json`**, dropping every tunnel. This project does not expose it.

## Cloud API cheat sheet

| Operation | Endpoint | Notes |
|---|---|---|
| List tunnels | `GET /v4/tunnels` | |
| Account info | `GET /v4/user/info` | `traffic: [used, quota]` |
| Node list | `GET /v4/nodes` | Returns a map keyed by node id |
| Create tunnel | `POST /v4/tunnels` | Requires name/node/local_ip/local_port (`type` defaults to `tcp`) |
| Edit tunnel | `POST /v4/tunnel/edit` | Whole-object overwrite semantics |
| Delete tunnel | `POST /v4/tunnel/delete` | Body `{"ids":"<id>"}` — **a string, not an array** |

Singular paths (`/v4/tunnel/*`) operate on one tunnel; plural (`/v4/tunnels`) operates on the collection. Mixing them up yields 404s all the way down.

## Development

```bash
npm test             # run all tests (58, zero network calls, never touches the real service)
npm run check        # syntax check
npm start            # run directly in stdio mode
```

Tests come in three layers:

- `test/unit.test.mjs` (18) — pure logic: tool registration completeness, tunnel-name rules, cloud payload shape, timestamp precision, schema self-consistency (recursive, including array items)
- `test/protocol.test.mjs` (16) — JSON-RPC dispatch: initialize / tools/list / error codes / notifications produce no response / version negotiation / the confirm gate on write tools
- `test/write.test.mjs` (24) — write paths: isolated with a temp dir + stubbed fetch + a fake service name (`__NoSuchServiceForTest__`), so **the real config and service are never touched**. Covers the edit stop→edit→start rollback, delete rollback and name cross-check, all four `resolveTunnel` branches, four `apiRequest` error paths, and backup collision resistance

CI runs on GitHub Actions across Node 18/20/22 × Ubuntu/Windows — six combinations. A separate `guard` job rejects commits containing hardcoded tokens or real account/tunnel ids (scans `.md` too, excluding the test dir and the workflow itself).

After editing `server.mjs`, the running MCP child process still holds the old code. In DSH:

```
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=false
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=true
```

No need to restart the whole host.

## Known limitations

- **Windows only.** `restart_service` relies on PowerShell's `Restart-Service`, and the default config paths are Windows ones. Service-control tools fail loudly rather than silently on other platforms.
- **`edit_tunnel` interrupts the tunnel.** It must stop before editing. Other tunnels under the same service are briefly interrupted too, because the service restarts as a whole.
- **Backups are never pruned.** Each write operation that touches `auto_start_tunnels` leaves a file in `mcp-backups/`; clean them up manually.

## License

MIT
