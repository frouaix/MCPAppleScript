import { createServer, get } from "node:http";
import { once } from "node:events";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ConfigSchema } from "../../src/config/schema.js";
import type { runExecutor } from "../../src/exec/executor.js";
import { McpHttpHandler } from "../../src/http/mcp-handler.js";
import { SessionGrantStore } from "../../src/policy/session-grants.js";
import { WriteConfirmations } from "../../src/http/write-confirmations.js";
import { Logger } from "../../src/util/logging.js";

async function setup(executor?: typeof runExecutor, now: () => number = Date.now) {
  let handler: McpHttpHandler;
  const listener = createServer((req, res) => void handler.handle(req, res));
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing listener address");
  const resource = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const grants = new SessionGrantStore(now);
  const confirmations = new WriteConfirmations();
  handler = new McpHttpHandler(
    resource,
    ConfigSchema.parse({ permissions: { default: "readwrite" } }),
    new Logger({ level: "error", redact: [] }),
    grants,
    confirmations,
    executor
  );
  return { listener, handler, grants, confirmations, resource };
}

describe("Streamable HTTP capability boundary", () => {
  it("tracks app tool use by approval, not discovery or other approvals", async () => {
    let now = Date.now();
    const { listener, handler, grants, resource } = await setup(
      async (request) => ({
        requestId: request.requestId,
        ok: true,
        result: {},
        stdout: "",
        stderr: "",
      }),
      () => now
    );
    const expiresAt = now + 60_000;
    const firstGrant = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "read" },
      expiresAt,
      familyId: "approval",
    });
    const otherGrant = grants.issue({
      clientId: "other",
      resource: resource.href,
      permissions: { notes: "read" },
      expiresAt,
      familyId: "other-approval",
    });
    const headers = { Authorization: `Bearer ${firstGrant.token}` };
    const client = new Client({ name: "client", version: "1" });
    const transport = new StreamableHTTPClientTransport(resource, { requestInit: { headers } });
    try {
      await client.connect(transport);
      await client.listTools();
      await client.callTool({ name: "macos.ping", arguments: {} });
      assert.equal(
        (await client.callTool({ name: "notes.get_note", arguments: {} })).isError,
        true
      );
      assert.equal(grants.lastUsedAt("approval"), undefined);

      now += 1_000;
      await client.callTool({ name: "notes.list_notes", arguments: { dryRun: true } });
      assert.equal(grants.lastUsedAt("approval"), now);
      assert.equal(grants.lastUsedAt("other-approval"), undefined);

      const refreshed = grants.issue({
        clientId: "client",
        resource: resource.href,
        permissions: { notes: "read" },
        expiresAt,
        familyId: "approval",
      });
      headers.Authorization = `Bearer ${refreshed.token}`;
      assert.equal(grants.lastUsedAt("approval"), now);
      now += 1_000;
      await client.callTool({ name: "notes.list_notes", arguments: { dryRun: true } });
      assert.equal(grants.lastUsedAt("approval"), now);
      grants.revoke(firstGrant.grantId);
      assert.equal(grants.lastUsedAt("approval"), now);
      assert.equal(new SessionGrantStore().lastUsedAt("approval"), undefined);
      grants.revokeFamily("approval");
      assert.equal(grants.lastUsedAt("approval"), undefined);
      grants.revoke(otherGrant.grantId);
    } finally {
      await client.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("renews an expired access token without losing its MCP session", async () => {
    const { listener, handler, grants, resource } = await setup();
    const familyExpiresAt = Date.now() + 5_000;
    const firstGrant = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "read" },
      expiresAt: Date.now() + 300,
      familyId: "approval",
      familyExpiresAt,
    });
    const headers: Record<string, string> = {
      Authorization: `Bearer ${firstGrant.token}`,
    };
    const client = new Client({ name: "client", version: "1" });
    const transport = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers },
    });
    try {
      await client.connect(transport);
      assert.ok((await client.listTools()).tools.some((tool) => tool.name === "notes.list_notes"));

      await new Promise((resolve) => setTimeout(resolve, 400));
      const refreshedGrant = grants.issue({
        clientId: "client",
        resource: resource.href,
        permissions: { notes: "read" },
        expiresAt: Date.now() + 1_000,
        familyId: "approval",
        familyExpiresAt,
      });
      headers.Authorization = `Bearer ${refreshedGrant.token}`;

      const unrelatedGrant = grants.issue({
        clientId: "client",
        resource: resource.href,
        permissions: { notes: "read" },
        expiresAt: Date.now() + 1_000,
        familyId: "different-approval",
        familyExpiresAt: Date.now() + 5_000,
      });
      const unrelatedRequest = await fetch(resource, {
        method: "POST",
        headers: {
          ...headers,
          Authorization: `Bearer ${unrelatedGrant.token}`,
          "Mcp-Session-Id": transport.sessionId ?? "",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(unrelatedRequest.status, 401);

      assert.ok((await client.listTools()).tools.some((tool) => tool.name === "notes.list_notes"));
      assert.deepEqual(grants.list()[0]?.sessionIds, [transport.sessionId]);
    } finally {
      await client.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("isolates sessions and rejects revoked or cross-session bearer tokens", async () => {
    const { listener, grants, handler, resource } = await setup();
    const notes = grants.issue({
      clientId: "notes-client",
      resource: resource.href,
      permissions: { notes: "read" },
      expiresAt: Date.now() + 60_000,
    });
    const calendar = grants.issue({
      clientId: "calendar-client",
      resource: resource.href,
      permissions: { calendar: "read" },
      expiresAt: Date.now() + 60_000,
    });
    const first = new Client({ name: "notes-client", version: "1" });
    const second = new Client({ name: "calendar-client", version: "1" });
    const transport1 = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${notes.token}` } },
    });
    const transport2 = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${calendar.token}` } },
    });
    try {
      await Promise.all([first.connect(transport1), second.connect(transport2)]);
      const [notesTools, calendarTools] = await Promise.all([
        first.listTools(),
        second.listTools(),
      ]);
      assert.ok(notesTools.tools.some((tool) => tool.name === "notes.list_notes"));
      assert.ok(!notesTools.tools.some((tool) => tool.name === "calendar.list_events"));
      assert.ok(calendarTools.tools.some((tool) => tool.name === "calendar.list_events"));
      const crossSession = await fetch(resource, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${calendar.token}`,
          "Mcp-Session-Id": transport1.sessionId ?? "",
        },
      });
      assert.equal(crossSession.status, 401);
      assert.notEqual(
        (await first.callTool({ name: "notes.list_notes", arguments: { dryRun: true } })).isError,
        true
      );
      grants.revoke(notes.grantId);
      await assert.rejects(handler.revokeSession(transport1.sessionId ?? ""), /not found/);
      const revoked = await fetch(resource, {
        headers: {
          Authorization: `Bearer ${notes.token}`,
          "Mcp-Session-Id": transport1.sessionId ?? "",
          Accept: "text/event-stream",
        },
      });
      assert.equal(revoked.status, 401);
      await transport2.terminateSession();
      const third = new Client({ name: "third", version: "1.0.0" });
      await third.connect(
        new StreamableHTTPClientTransport(resource, {
          requestInit: { headers: { Authorization: `Bearer ${calendar.token}` } },
        })
      );
      assert.ok(
        (await third.listTools()).tools.some((tool) => tool.name === "calendar.list_events")
      );
      await third.close();
    } finally {
      await first.close();
      await second.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("rejects untrusted origins, incorrect hosts and unauthenticated requests", async () => {
    const { listener, resource, grants, handler } = await setup();
    const { token } = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "read" },
      expiresAt: Date.now() + 60_000,
    });
    try {
      assert.equal((await fetch(resource)).status, 401);
      assert.equal(
        (
          await fetch(resource, {
            headers: { Origin: "https://evil.example", Authorization: `Bearer ${token}` },
          })
        ).status,
        403
      );
      const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
        const request = get(resource, { headers: { Host: "evil.example" } }, (response) => {
          response.resume();
          resolve(response.statusCode);
        });
        request.on("error", reject);
      });
      assert.equal(badHostStatus, 403);
    } finally {
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("expires a live session without waiting for another request", async () => {
    const { listener, handler, grants, resource } = await setup();
    const grant = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "read" },
      expiresAt: Date.now() + 500,
    });
    const client = new Client({ name: "client", version: "1" });
    const transport = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
    });
    const expired = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Session did not expire")), 3000);
      timeout.unref();
      const unsubscribe = grants.onRevocation((event) => {
        if (event.familyId === grant.grantId && event.reason === "family-revoked") {
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        }
      });
    });
    try {
      await client.connect(transport);
      await expired;
      await assert.rejects(handler.revokeSession(transport.sessionId ?? ""), /not found/);
      assert.equal(
        (await fetch(resource, { headers: { Authorization: `Bearer ${grant.token}` } })).status,
        401
      );
    } finally {
      await client.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("requires local confirmation and does not execute after revocation", async () => {
    let executions = 0;
    const { listener, handler, grants, confirmations, resource } = await setup(async (request) => {
      executions++;
      return { requestId: request.requestId, ok: true, result: {}, stdout: "", stderr: "" };
    });
    const grant = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "readwrite" },
      expiresAt: Date.now() + 60_000,
    });
    const client = new Client(
      { name: "test", version: "1" },
      { capabilities: { elicitation: { form: {} } } }
    );
    const transport = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
    });
    let clientPrompts = 0;
    client.setRequestHandler(ElicitRequestSchema, async () => {
      clientPrompts++;
      return { action: "accept", content: { confirm: true } };
    });
    try {
      await client.connect(transport);
      const requested = new Promise<void>((resolve) => {
        const unsubscribe = confirmations.onChange(() => {
          if (confirmations.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const call = client.callTool({ name: "app.delete", arguments: { app: "notes", id: "fake" } });
      const rejected = assert.rejects(call);
      await requested;
      assert.equal(clientPrompts, 0);
      assert.equal(executions, 0);
      const [pending] = confirmations.list();
      assert.ok(pending);
      await handler.revokeSession(transport.sessionId ?? "");
      await client.close();
      await rejected;
      assert.throws(() => confirmations.decide(pending.id, true), /not found/);
      assert.equal(executions, 0);
    } finally {
      await client.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("executes a consequential operation only after local approval", async () => {
    let executions = 0;
    const { listener, handler, grants, confirmations, resource } = await setup(async (request) => {
      executions++;
      return { requestId: request.requestId, ok: true, result: {}, stdout: "", stderr: "" };
    });
    const grant = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "readwrite" },
      expiresAt: Date.now() + 60_000,
    });
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
    });
    try {
      await client.connect(transport);
      for (const allow of [false, true]) {
        const requested = new Promise<void>((resolve) => {
          const unsubscribe = confirmations.onChange(() => {
            if (confirmations.list().length) {
              unsubscribe();
              resolve();
            }
          });
        });
        const result = client.callTool({
          name: "app.delete",
          arguments: { app: "notes", id: "fake" },
        });
        await requested;
        const [pending] = confirmations.list();
        assert.ok(pending);
        assert.equal(pending.clientId, "client");
        confirmations.decide(pending.id, allow);
        assert.equal((await result).isError === true, !allow);
        assert.equal(executions, allow ? 1 : 0);
      }
    } finally {
      await client.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("withdraws a confirmation when the MCP request is cancelled", async () => {
    let executions = 0;
    const { listener, handler, grants, confirmations, resource } = await setup(async (request) => {
      executions++;
      return { requestId: request.requestId, ok: true, result: {}, stdout: "", stderr: "" };
    });
    const grant = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "readwrite" },
      expiresAt: Date.now() + 60_000,
    });
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
    });
    try {
      await client.connect(transport);
      const requested = new Promise<void>((resolve) => {
        const unsubscribe = confirmations.onChange(() => {
          if (confirmations.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const controller = new AbortController();
      const call = client.callTool(
        { name: "app.delete", arguments: { app: "notes", id: "fake" } },
        undefined,
        { signal: controller.signal }
      );
      const rejected = assert.rejects(call);
      await requested;
      const [pending] = confirmations.list();
      assert.ok(pending);
      const withdrawn = new Promise<void>((resolve) => {
        const unsubscribe = confirmations.onChange(() => {
          if (!confirmations.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      controller.abort();
      await rejected;
      await withdrawn;
      assert.throws(() => confirmations.decide(pending.id, true), /not found/);
      assert.equal(executions, 0);
    } finally {
      await client.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it("withdraws a confirmation when the HTTP response disconnects", async () => {
    let executions = 0;
    const { listener, handler, grants, confirmations, resource } = await setup(async (request) => {
      executions++;
      return { requestId: request.requestId, ok: true, result: {}, stdout: "", stderr: "" };
    });
    const grant = grants.issue({
      clientId: "client",
      resource: resource.href,
      permissions: { notes: "readwrite" },
      expiresAt: Date.now() + 60_000,
    });
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(resource, {
      requestInit: { headers: { Authorization: `Bearer ${grant.token}` } },
    });
    try {
      await client.connect(transport);
      const requested = new Promise<void>((resolve) => {
        const unsubscribe = confirmations.onChange(() => {
          if (confirmations.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const controller = new AbortController();
      const call = fetch(resource, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${grant.token}`,
          "Mcp-Session-Id": transport.sessionId ?? "",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        signal: controller.signal,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "disconnected-request",
          method: "tools/call",
          params: { name: "app.delete", arguments: { app: "notes", id: "fake" } },
        }),
      }).catch(() => undefined);
      await requested;
      const [pending] = confirmations.list();
      assert.ok(pending);
      const withdrawn = new Promise<void>((resolve) => {
        const unsubscribe = confirmations.onChange(() => {
          if (!confirmations.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      controller.abort();
      await call;
      await withdrawn;
      assert.throws(() => confirmations.decide(pending.id, true), /not found/);
      assert.equal(executions, 0);
    } finally {
      await client.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });
});
