# MCPmacosApps

A local HTTP MCP server for controlled automation on macOS.

> [!CAUTION]
> This software can read, create, modify, and delete personal data in local apps.
> Enable only the access you need. `readwrite` permits writes; some require separate
> confirmation. Data returned to an MCP client may be sent to its model provider.
> The software is provided as-is, with no warranty. See [LICENSE](LICENSE).

## Setup

On macOS, install Node.js 20.12.0+, pnpm 8+, and Xcode command-line tools, then run:

```bash
pnpm install
bash scripts/build-local-app.sh
open dist/MCPmacosApps.app
```

Configure an HTTP MCP client with `http://127.0.0.1:39147/mcp`, sign in, and approve
the requested per-app access in MCPmacosApps. GitHub Copilot OAuth sign-in, Notes
reads and write confirmation have been exercised; revocation remains unverified
end to end. The app is experimental and has not been fully security-tested.

The app loads `~/.config/macos-apps-mcp/config.json`, or the path in
`MACOS_APPS_MCP_CONFIG`. Access defaults to `off`. Configure the maximum permitted
access before approving a client, for example:

```json
{
  "permissions": {
    "default": "off",
    "apps": { "notes": "readwrite", "calendar": "read" }
  }
}
```

Use `off`, `read`, or `readwrite` with short app names. `permissions.default` sets
the ceiling for all apps; entries in `apps` override it. Restart the app after editing
the configuration. Each client approval can narrow, but cannot exceed, that ceiling.
Finder also requires `finder.allowedPaths`; Safari JavaScript requires
`safari.doJavaScript: true`.

The app asks for separate local confirmation for updates, deletions, and actions named
`send`, `move`, or `do_javascript`. Other supported writes require `readwrite` without
an additional prompt. Dry runs require permission but do not access app data.

Choose an approval duration of 24 hours, 7 days, or 30 days. Approval records and
refresh-token hashes are stored in the app's local Keychain item; access tokens and
sessions are not. After a restart, the client must reconnect and refresh; some clients
may require manual reconnection. Access tokens last up to one hour and support eight
concurrent sessions. Refresh tokens are not rotated: a stolen token can be used until
approval expiry or revocation. A restored Keychain backup may restore old approvals.

The login Keychain must be unlocked and accessible to the signed app. If its approval
item is missing, invalid, or inaccessible, the app fails closed rather than silently
discarding approvals. A failed revocation is not durable and may return after restart.
To intentionally reset **all** approvals, quit the app, unlock the login Keychain,
delete its `com.mcp-macos-apps.local-app.approvals` item in Keychain Access if present,
then delete `~/Library/Application Support/MCPmacosApps/approval-keychain-created`
and restart the app. Clients must obtain new approvals.
If Copilot remains on **Authenticating…** despite working tools, restart Copilot.
Service logs: `~/Library/Logs/MCPmacosApps/service.log`.

macOS Automation, Calendar, Reminders, Contacts, and Photos permissions are separate
from MCP grants. Use the app's permission probe to inspect attribution and **Reset macOS
permissions…** if necessary. Builds signed with the same Apple Development identity
preserve macOS grants; ad-hoc builds do not. The build uses the first valid signing
identity, or ad-hoc signing if none exists; `MCP_APP_SIGNING_IDENTITY` overrides it.
The app is not notarized.

## Architecture

The loopback gateway forwards requests over a private Unix socket to an app-owned
backend. OAuth approval establishes per-app grants; each call is validated and
authorized before an adapter invokes parameterized AppleScript or MCPBridge's native
frameworks. The gateway cannot approve writes. This is not a macOS sandbox: arbitrary
same-user processes and backend bugs can bypass these controls.

Adapters cover Notes, Calendar, Reminders, Mail, Contacts, Messages, Photos, Music,
Finder, and Safari. Support varies by app. The approval UI currently exposes Calendar,
Reminders, Contacts, Photos, Notes, Messages, Mail, and Safari.
See [tools](docs/TOOLS.md), [architecture](docs/ARCHITECTURE.md), and
[security review](SECURITY-REVIEW.md).

## Development

Pull requests are not accepted. Please [open an issue](https://github.com/frouaix/MCPAppleScript/issues)
instead. The authors prefer to spend their tokens generating code according to their own
principles rather than reviewing code from unknown sources.

```bash
pnpm build
pnpm test:unit
pnpm test:integration
pnpm lint
```

Integration tests use isolated configuration and dry runs. Real-app reads are opt-in
with `MACOS_APPS_E2E=1` and may request macOS consent. See [testing](docs/TESTING.md)
and [development setup](DEVSETUP.md).
