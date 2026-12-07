# Architecture

The local app starts a loopback HTTP gateway and an app-owned backend over a private
Unix socket. OAuth with PKCE and local approval establishes per-app session grants.
Each MCP call is validated and authorized against its grant and the configured ceiling.
Required write confirmations are decided in the app, not by the MCP client.
The app stores approved permissions and refresh-token hashes in one local Keychain
item. The backend communicates with the app over private pipes; access tokens,
authorization codes, and MCP sessions remain in memory. Persisted approvals remain
subject to the current ceiling, expiry and revocation.

Adapters map operations to internal templates. Calendar and Reminders use EventKit;
Contacts uses the Contacts framework; Photos uses PhotoKit. MCPBridge invokes native
frameworks; other apps use parameterized AppleScript through `osascript` without a shell.
No arbitrary script or template dispatch is exposed to clients.

The gateway cannot issue grants or approve writes. Neither this split nor the per-app
policy is a sandbox against arbitrary processes running as the same macOS user.
macOS privacy grants are separate from the server's read/write policy. Finder path
allowlisting is not protection against concurrent filesystem changes.

Key modules under `packages/mcp-server/src/`:

| Path | Responsibility |
|---|---|
| `app-service.ts`, `http/` | Gateway, OAuth, approval, session and confirmation lifecycle |
| `server.ts`, `tools/` | MCP tool registration and validation |
| `config/`, `policy/` | Configuration, ceilings and per-call authorization |
| `adapters/`, `templates/`, `exec/` | App validation and native or AppleScript execution |

See [tools](TOOLS.md), [executor contracts](CONTRACTS.md), and [testing](TESTING.md).
