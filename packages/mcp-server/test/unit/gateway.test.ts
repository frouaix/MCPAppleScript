import assert from "node:assert/strict";
import { mkdtemp, rmdir, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ConfigSchema } from "../../src/config/schema.js";
import { ApprovalQueue } from "../../src/http/approval-queue.js";
import { startGateway } from "../../src/http/gateway.js";
import { startLocalService } from "../../src/http/local-service.js";
import { Logger } from "../../src/util/logging.js";

describe("private execution backend", () => {
  it("independently checks tokens, scopes, and local confirmation behind the gateway", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mcp-gateway-test-"));
    const path = join(directory, "backend.sock");
    const gateway = await startGateway(path);
    let backend: Awaited<ReturnType<typeof startLocalService>> | undefined;
    let executions = 0;
    const client = new Client({ name: "gateway-test", version: "1" });
    try {
      backend = await startLocalService({
        config: ConfigSchema.parse({ permissions: { default: "readwrite" } }),
        logger: new Logger({ level: "error", redact: [] }),
        approvals: new ApprovalQueue(),
        privateSocket: { path, publicPort: gateway.port },
        executor: async (request) => {
          if (!request.dryRun) {
            executions++;
            assert.equal(request.templateId, "notes.delete_note");
          }
          return { requestId: request.requestId, ok: true, result: {}, stdout: "", stderr: "" };
        },
      });
      const service = backend;
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await fetch(service.resource)).status, 401);

      // Bypassing the gateway's filtering still does not bypass backend validation.
      const backendStatus = (headers: Record<string, string>) =>
        new Promise<number | undefined>((resolve, reject) => {
          const req = request({ socketPath: path, path: "/mcp", headers }, (res) => {
            res.resume();
            resolve(res.statusCode);
          });
          req.on("error", reject);
          req.end();
        });
      assert.equal(await backendStatus({ Host: service.resource.host }), 401);
      assert.equal(await backendStatus({ Host: "evil.example" }), 403);
      assert.equal(await backendStatus({ Host: service.resource.host, Origin: "" }), 403);
      const grant = service.grants.issue({
        clientId: "gateway-test",
        resource: service.resource.href,
        permissions: { notes: "readwrite" },
        expiresAt: Date.now() + 60_000,
      });
      const transport = new StreamableHTTPClientTransport(service.resource, {
        requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
      });
      await client.connect(transport);
      assert.equal(
        (await client.callTool({ name: "notes.list_notes", arguments: { dryRun: true } })).isError,
        undefined
      );
      assert.equal(
        (await client.callTool({ name: "calendar.list_events", arguments: { day: "today" } }))
          .isError,
        true
      );
      const requested = new Promise<void>((resolve) => {
        const unsubscribe = service.confirmations.onChange(() => {
          if (service.confirmations.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const call = client.callTool({
        name: "app.delete",
        arguments: { app: "notes", id: "nonexistent-synthetic-id" },
      });
      await requested;
      const [pending] = service.confirmations.list();
      assert.ok(pending);
      const forgedApproval = await fetch(new URL("/confirm-write", service.resource), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${grant.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ confirmationId: pending.id, confirmed: true }),
      });
      assert.equal(forgedApproval.status, 404);
      assert.equal(service.confirmations.list().length, 1);
      service.confirmations.decide(pending.id, false);
      assert.equal((await call).isError, true);
      assert.equal(executions, 0);
      const approved = new Promise<void>((resolve) => {
        const unsubscribe = service.confirmations.onChange(() => {
          const [confirmation] = service.confirmations.list();
          if (confirmation) {
            unsubscribe();
            service.confirmations.decide(confirmation.id, true);
            resolve();
          }
        });
      });
      const approvedCall = client.callTool({
        name: "app.delete",
        arguments: { app: "notes", id: "nonexistent-synthetic-id" },
      });
      await approved;
      assert.notEqual((await approvedCall).isError, true);
      assert.equal(executions, 1);
      service.grants.revoke(grant.grantId);
      assert.equal(
        await backendStatus({
          Host: service.resource.host,
          Authorization: `Bearer ${grant.token}`,
          "Mcp-Session-Id": transport.sessionId ?? "",
        }),
        401
      );
    } finally {
      await client.close();
      await gateway.close();
      await backend?.close();
      await rmdir(directory);
    }
  });

  it("fails explicitly when the private backend is unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mcp-gateway-test-"));
    const gateway = await startGateway(join(directory, "absent.sock"));
    try {
      assert.equal((await fetch(`http://127.0.0.1:${gateway.port}/mcp`)).status, 502);
    } finally {
      await gateway.close();
      await rmdir(directory);
    }
  });
});
