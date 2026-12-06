# HTTP mode security review

Reviewed against commit `91de647`. This was a static review of the experimental HTTP
request path, not a penetration test or a review of every feature in the repository.

## Findings

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|----------|------|-------|---------------|------------|
| — | — | — | — | No confirmed vulnerabilities in the reviewed HTTP path | — |

## Scope

The review traced the loopback gateway and Unix-socket backend, OAuth registration,
PKCE, token issuance and refresh, approval and grant revocation, session binding,
per-app permissions, write confirmations, and execution through adapters and native
helpers. It also inspected relevant tests, build configuration, and documentation.

## Risks and verification gaps

- The native MCPBridge helper accepts operations from stdin without independently
  checking HTTP permissions. A separate process running as the same user might be
  able to invoke it using existing macOS permissions, depending on TCC attribution.
  This was not verified and is not a confirmed vulnerability; same-user processes
  are already outside the documented HTTP security boundary.
- At the reviewed revision, approval refresh tokens were not rotated and could be used
  for up to 24 hours. An access token could serve up to eight concurrent sessions.
  See the README for the current approval lifetime and persistence behavior.
  These are documented design trade-offs, not confirmed vulnerabilities.
- The reviewer did not run tests or exercise the packaged app. The user reported a
  satisfactory end-to-end write-permission test; revocation across sessions remains
  unverified end to end.
