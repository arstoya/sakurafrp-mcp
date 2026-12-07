# sakurafrp-mcp

**English** | [简体中文](README.zh-CN.md)

An MCP (Model Context Protocol) server for SakuraFrp (樱花内网穿透 / NatSakura reverse proxy service). Zero dependencies, single file, stdio transport.

It lets an AI assistant manage your SakuraFrp tunnels directly: check traffic and quota, browse nodes, create / edit / delete tunnels, and control the local launcher service.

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

### Read-only (5, no parameters)

| Tool | Parameters | Top-level response fields |
|---|---|---|
| `list_tunnels` | none | `count`, `quota{used,total}`, `tunnels[]`, `note` |
| `user_info` | none | `id`, `name`, `realnameLevel`, `speed`, `tunnelQuota`, `group{name,level,expiresAt}`, `traffic{usedBytes,totalBytes,usedGB,totalGB,usedPercent}` |
| `nodes` | none | `count`, `nodes[]` |
| `local_status` | none | `service{name,status,error}`, `processes{SakuraFrpService.exe[],SakuraLauncher.exe[],frpc.exe[]}`, `frpcConnections[]`, `nodeConnectionsEstablished`, `autoStartTunnels[]`, `webbuiPort`, `localChecks[]`, `tokenPresent`, `configPath` |
| `logs` | `limit` (number, default 60, range 1–2000), `tunnel` (string filter) | `file`, `fileMtime`, `totalMatchingLines`, `returned`, `filter`, `lines[]` |

Each item of `tunnels[]` carries: `id`, `name`, `node`, `type`, `local` (e.g. `127.0.0.1:28920`), `remote`, `online`, `status`, `statusReason`, `note`, `nodeName`, `autoStart`.

On `user_info`: `group.expiresAt` is the **user-group expiry date** (what the launcher panel shows as your plan expiry), not a separate "VIP" field.

### Write operations (7, all require `confirm: true`)

| Tool | Required | Optional | Behavior |
|---|---|---|---|
| `create_tunnel` | `name`, `node`, `local_ip`, `local_port` | `type` (default `tcp`), `remote` (empty = auto-allocated), `note`, `extra`, `start` (default true), `confirm` | Creates the tunnel; starts it immediately by default |
| `edit_tunnel` | `tunnel` (id or name) | `name`, `type`, `node`, `local_ip`, `local_port`, `remote`, `note`, `extra`, `confirm` | Strictly four steps: stop → edit → start → verify |
| `delete_tunnel` | `tunnel` (id or name) | `name` (cross-check), `confirm` | Stops first, then deletes; auto-rolls back on failure |
| `start_tunnel` | `tunnel` (id or name) | `confirm` | Adds to `auto_start_tunnels` + restarts the service |
| `stop_tunnel` | `tunnel` (id or name) | `confirm` | Removes from `auto_start_tunnels` + restarts the service; waits about 3 extra seconds and re-checks |
| `restart_service` | — | `confirm` | Restarts the Windows service |
| `set_auto_start` | `tunnelIds` (number array) | `confirm` | Replaces `auto_start_tunnels` wholesale |

The `name` rule: 3–20 characters, letters / digits / underscore only.

**Backup boundary**: only write operations that change `auto_start_tunnels` back up `config.json` to `mcp-backups/` beside it before executing. `create_tunnel` / `delete_tunnel` change cloud-side data — a local `config.json` backup cannot restore a deleted tunnel; only the `auto_start_tunnels` entry is recoverable.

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
| `SAKURA_PWSH` | auto-detected | PowerShell executable. Detection order: `C:\Program Files\PowerShell\7\pwsh.exe` → `7-preview` → `pwsh` on PATH → `powershell.exe` |
| `SAKURA_API_BASE` | `https://api.natfrp.com/v4` | Cloud API base |
| `SAKURA_HTTP_TIMEOUT` | `15000` | Per-request HTTP timeout in ms |
| `SAKURA_WAIT_ATTEMPTS` | `10` | Number of cloud-state polls after edit / start |
| `SAKURA_WAIT_INTERVAL` | `2000` | Interval between polls in ms. Defaults add up to about 20 s of waiting. |

**The token is read from `config.json` only — no second copy is stored anywhere.**

## Three technical points you must understand

### 1. Changing tunnel config requires stop → edit → start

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

### 2. `online: true` lies

It only means the frpc process is alive. It does not mean frpc picked up the new config. Verification must look at the actual public response (HTTP 200 vs 000), not cloud fields.

### 3. The port trap

A tunnel's `local_port` may point at **plain HTTP** or at **self-signed HTTPS**. SakuraFrp's mainland China nodes intercept plain HTTP (returning `501 Not Implemented` with `Server: SakuraFrp`).

If your service speaks HTTPS (Jellyfin's 8920, for instance), the tunnel must target that HTTPS port, not 8096. `local_status` probes the port automatically — it tries http first, then https — and the `scheme` field in the response tells you which one hit.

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

## Protocol details (key messages, partial)

The local named pipe `\\.\pipe\SakuraFrpService3` speaks gRPC over HTTP/2, but **server reflection is not registered**. Key messages recovered from the binary (partial — `ServiceConfig`, `TunnelAuthRequest` and `Empty` are referenced by the service but not reproduced here):

```protobuf
service NatfrpService {          // path /NatfrpService/<Method>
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

**Warning**: `UpdateTunnel(action=Update)` only mutates local design state, does not push to the cloud, and **wipes `auto_start_tunnels` from `config.json`**, dropping every tunnel. This project does not expose it.

## Tests and CI

73 tests, 0 failures, zero network requests:

- `test/unit.test.mjs` (18) — pure logic: tool registration completeness, tunnel-name rules, cloud payload shape, timestamp precision, schema self-consistency (recursive, including array items)
- `test/protocol.test.mjs` (16) — JSON-RPC dispatch: initialize / tools/list / error codes / notifications produce no response / version negotiation / the confirm gate on write tools
- `test/write.test.mjs` (24) — write paths: isolated with a temp-dir config + stubbed `fetch` + a fake service name (`SAKURA_SERVICE=__NoSuchServiceForTest__`), so **the real config and service are never touched**. Covers the edit stop→edit→start rollback, delete rollback and name cross-check, all four `resolveTunnel` branches, four `apiRequest` error paths, and backup collision resistance
- `test/reliability.test.mjs` (15) — reliability regressions: a failed service restart must surface as an error rather than a silent success, config rollback after failure, `edit_tunnel` keeping `steps` and backup path when it fails mid-way, `probeEndpoint` surviving response-stream errors instead of crashing the process, concurrent writes serialised so they cannot overwrite each other, `create_tunnel`'s `autoStarted` reflecting the outcome rather than the input, and atomic `config.json` writes that preserve indentation

npm scripts: `start` = `node server.mjs`, `test` = `node --test` with the four files listed explicitly, `check` = `node --check server.mjs`. The files are listed explicitly because `node --test` does not expand globs on Node 18/20.

**Test safety valve**: `writeConfig()` detects whether it is running under the test harness (`NODE_TEST_CONTEXT`, `SAKURA_TEST_NO_RESTART=1`, or a `.test.mjs` entrypoint). If so and `SAKURA_CONFIG` points outside a temp directory, it throws instead of writing. This guards a class of accident: a test or throwaway script that forgets to set `SAKURA_CONFIG` would otherwise edit the real `config.json`.

CI runs on GitHub Actions across Node 18/20/22 × Ubuntu/Windows — six combinations. A separate `guard` job rejects commits containing hardcoded tokens or real account/tunnel ids (scans `.md` too, excluding the test dir and the workflow itself).

## Development

```bash
npm test             # run all 73 tests (zero network, never touches the real service)
npm run check        # syntax check
npm start            # run directly in stdio mode
```

After editing `server.mjs`, the running MCP child process still holds the old code. In DSH:

```
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=false
plugin_manager action=set_plugin target="include:mcp-sakurafrp" enabled=true
```

No need to restart the whole host.

## Known limitations

- **Windows only.** `restart_service` relies on PowerShell's `Restart-Service`, and the default config paths are Windows ones. Service-control tools fail loudly rather than silently on other platforms.
- **`edit_tunnel` interrupts the tunnel.** It must stop before editing, and other tunnels under the same service are briefly interrupted too, because the service restarts as a whole.
- **Backups are never pruned.** Each write operation that touches `auto_start_tunnels` leaves a `config.json` snapshot in `mcp-backups/`; clean them up manually.

## License

MIT
