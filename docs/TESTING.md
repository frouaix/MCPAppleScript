# Testing

Run `pnpm test:unit` and `pnpm test:integration`. Protocol tests use isolated
HTTP sessions, synthetic grants, and dry runs; they do not access personal app data.
Unit tests cover policy, adapters, authorization, confirmation, and execution.

`MACOS_APPS_LOCAL_APP_BINARY` enables the synthetic packaged service lifecycle test.
`MACOS_APPS_INSPECTOR_BINARY` and `MACOS_APPS_MCPDO_BINARY` enable external-client
OAuth checks with isolated storage.

`MACOS_APPS_E2E=1 pnpm test:integration` enables real-app reads on macOS, with `CI`
unset. These read containers under a read-only grant, may prompt for macOS consent,
and never write app data. They are skipped in CI. Passing tests does not establish
compatibility with every macOS app or version.
