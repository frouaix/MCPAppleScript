import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const binary = process.env.MACOS_APPS_LOCAL_APP_BINARY;

it(
  "packaged app starts its gateway, requires local approval, and shuts both processes down",
  { skip: !binary, timeout: 20_000 },
  async (context) => {
    assert.ok(binary);
    const directory = await mkdtemp(join(tmpdir(), "mcp-app-test-"));
    const config = join(directory, "config.json");
    await writeFile(config, JSON.stringify({ permissions: { default: "off" } }));
    const child = spawn(binary, [], {
      env: { ...process.env, HOME: directory, MACOS_APPS_MCP_CONFIG: config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const stopped = new Promise<number | null>((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    });
    void stopped.catch(() => {});
    context.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await stopped;
      await rm(directory, { recursive: true, force: true });
    });
    const replies = new Map<string, (reply: Record<string, unknown>) => void>();
    let ready: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const lines = createInterface({ input: child.stdout });
    let approvalData: unknown = { version: 1, approvals: [] };
    lines.on("line", (line) => {
      const reply = JSON.parse(line) as Record<string, unknown>;
      if (reply.type === "ready") ready();
      else if (reply.type === "approval-storage") {
        if (reply.operation === "save") approvalData = reply.value;
        child.stdin.write(
          JSON.stringify({
            id: reply.id,
            type: "storage-result",
            ok: true,
            ...(reply.operation === "load" ? { value: approvalData } : {}),
          }) + "\n"
        );
      } else if (typeof reply.id === "string") {
        replies.get(reply.id)?.(reply);
        replies.delete(reply.id);
      }
    });
    const send = (command: Record<string, unknown>) => {
      const id = randomBytes(16).toString("hex");
      return new Promise<Record<string, unknown>>((resolve) => {
        replies.set(id, resolve);
        child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
      });
    };
    await Promise.race([
      started,
      stopped.then((code) => {
        throw new Error(`Packaged service exited before startup (${code}): ${stderr}`);
      }),
    ]);
    const snapshot = await send({ type: "snapshot" });
    assert.equal(snapshot.ok, true);
    const state = snapshot.result as { resource: string; grants: unknown[] };
    assert.equal(state.grants.length, 0);
    const resource = new URL(state.resource);
    assert.equal((await fetch(resource)).status, 401);
    const duplicate = spawn(binary, [], {
      env: { ...process.env, HOME: directory, MACOS_APPS_MCP_CONFIG: config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    createInterface({ input: duplicate.stdout }).on("line", (line) => {
      const request = JSON.parse(line) as Record<string, unknown>;
      if (request.type === "approval-storage") {
        duplicate.stdin.write(
          JSON.stringify({
            id: request.id,
            type: "storage-result",
            ok: true,
            value: approvalData,
          }) + "\n"
        );
      }
    });
    context.after(() => {
      if (duplicate.exitCode === null && duplicate.signalCode === null) duplicate.kill();
    });
    let duplicateError = "";
    duplicate.stderr.on("data", (chunk: Buffer) => {
      duplicateError += chunk.toString();
    });
    const duplicateExit = await new Promise<number | null>((resolve, reject) => {
      duplicate.once("exit", resolve);
      duplicate.once("error", reject);
    });
    assert.equal(duplicateExit, 1);
    assert.match(duplicateError, /EADDRINUSE/);
    assert.equal((await fetch(resource)).status, 401);
    const redirectUri = "http://127.0.0.1:49154/callback";
    const registration = await fetch(new URL("/register", resource), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Synthetic packaged smoke test",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(registration.status, 201);
    const { client_id: clientId } = (await registration.json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const authorize = new URL("/authorize", resource);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: resource.href,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    const authorization = fetch(authorize, { redirect: "manual" });
    let approvalId: string | undefined;
    const deadline = Date.now() + 5_000;
    while (!approvalId && Date.now() < deadline) {
      const reply = await send({ type: "snapshot" });
      approvalId = (reply.result as { pending: { id: string }[] }).pending[0]?.id;
    }
    assert.ok(approvalId);
    const decision = await send({ type: "decide", approvalId, grant: {}, durationHours: 24 });
    assert.equal(decision.ok, true);
    const approved = await authorization;
    assert.equal(approved.status, 302);
    const code = new URL(approved.headers.get("location") ?? "").searchParams.get("code");
    assert.ok(code);
    const tokenResponse = await fetch(new URL("/token", resource), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: resource.href,
      }),
    });
    assert.equal(tokenResponse.status, 200);
    const { access_token: token } = (await tokenResponse.json()) as { access_token: string };
    const client = new Client({ name: "packaged-test", version: "1" });
    context.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(resource, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      })
    );
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === "macos.ping"));
    assert.ok(!tools.some((tool) => tool.name.startsWith("notes.")));
    const revoked = await send({ type: "revoke-all" });
    assert.equal(revoked.ok, true);
    assert.equal(
      (await fetch(resource, { headers: { Authorization: `Bearer ${token}` } })).status,
      401
    );
    await client.close();
    child.stdin.end();
    assert.equal(await stopped, 0, stderr);
    await assert.rejects(fetch(resource));
  }
);

it(
  "does not let a duplicate startup modify live or expired approvals",
  { skip: !binary, timeout: 30_000 },
  async (context) => {
    assert.ok(binary);
    const directory = await mkdtemp(join(tmpdir(), "mcp-app-duplicate-test-"));
    const config = join(directory, "config.json");
    const clientsDirectory = join(directory, "Library/Application Support/MCPmacosApps");
    await mkdir(clientsDirectory, { recursive: true });
    await writeFile(config, JSON.stringify({ permissions: { default: "off" } }));
    const clientId = randomBytes(24).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const expiry = Date.now() + 10_000;
    const resource = `http://127.0.0.1:${process.env.MACOS_APPS_TEST_PORT ?? "39147"}/mcp`;
    await writeFile(
      join(clientsDirectory, "oauth-clients.json"),
      JSON.stringify([
        {
          client_id: clientId,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: "Synthetic client",
          redirect_uris: ["http://127.0.0.1:49154/callback"],
          token_endpoint_auth_method: "none",
        },
      ])
    );
    let approvalData = {
      version: 1,
      approvals: [expiry, expiry + 86_400_000].map((expiresAt, index) => ({
        digest: createHash("sha256")
          .update(index === 0 ? randomBytes(32) : refreshToken)
          .digest("hex"),
        id: randomBytes(16).toString("base64url"),
        clientId,
        resource,
        permissions: {},
        expiresAt,
      })),
    };
    const child = spawn(binary, [], {
      env: { ...process.env, HOME: directory, MACOS_APPS_MCP_CONFIG: config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stopped = new Promise<number | null>((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    });
    context.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await stopped;
      await rm(directory, { recursive: true, force: true });
    });
    child.stderr.resume();
    const started = new Promise<void>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (line) => {
        const request = JSON.parse(line) as Record<string, unknown>;
        if (request.type === "ready") resolve();
        if (request.type !== "approval-storage") return;
        if (request.operation === "save") approvalData = request.value as typeof approvalData;
        child.stdin.write(
          JSON.stringify({
            id: request.id,
            type: "storage-result",
            ok: true,
            ...(request.operation === "load" ? { value: approvalData } : {}),
          }) + "\n"
        );
      });
    });
    await Promise.race([
      started,
      stopped.then((code) => {
        throw new Error(`Service exited before startup: ${code}`);
      }),
    ]);
    assert.equal(approvalData.approvals.length, 2);
    const refresh = () =>
      fetch(new URL("/token", resource), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: refreshToken,
          resource,
        }),
      });
    const initial = await refresh();
    assert.equal(initial.status, 200);
    const token = (await initial.json()).access_token;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, expiry - Date.now() + 50)));
    const duplicate = spawn(binary, [], {
      env: { ...process.env, HOME: directory, MACOS_APPS_MCP_CONFIG: config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    context.after(() => {
      if (duplicate.exitCode === null && duplicate.signalCode === null) duplicate.kill();
    });
    duplicate.stderr.resume();
    let storageRequests = 0;
    createInterface({ input: duplicate.stdout }).on("line", (line) => {
      const request = JSON.parse(line) as Record<string, unknown>;
      if (request.type !== "approval-storage") return;
      storageRequests++;
      if (request.operation === "save") approvalData = request.value as typeof approvalData;
      duplicate.stdin.write(
        JSON.stringify({
          id: request.id,
          type: "storage-result",
          ok: true,
          ...(request.operation === "load" ? { value: approvalData } : {}),
        }) + "\n"
      );
    });
    const duplicateExit = await new Promise<number | null>((resolve, reject) => {
      duplicate.once("exit", resolve);
      duplicate.once("error", reject);
    });
    assert.equal(duplicateExit, 1);
    assert.equal(storageRequests, 0);
    assert.equal(approvalData.approvals.length, 2);
    assert.notEqual(
      (
        await fetch(resource, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
      401
    );
    assert.equal((await refresh()).status, 200);
    assert.equal(approvalData.approvals.length, 1);
  }
);

it(
  "stops when the controlling app disconnects during storage initialization",
  { skip: !binary, timeout: 10_000 },
  async (context) => {
    assert.ok(binary);
    const directory = await mkdtemp(join(tmpdir(), "mcp-app-startup-test-"));
    const config = join(directory, "config.json");
    await writeFile(config, JSON.stringify({ permissions: { default: "off" } }));
    const child = spawn(binary, [], {
      env: { ...process.env, HOME: directory, MACOS_APPS_MCP_CONFIG: config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stopped = new Promise<number | null>((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    });
    context.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await stopped;
      await rm(directory, { recursive: true, force: true });
    });
    child.stderr.resume();
    const requested = new Promise<void>((resolve) => {
      createInterface({ input: child.stdout }).on("line", (line) => {
        const request = JSON.parse(line) as Record<string, unknown>;
        if (request.type === "approval-storage") resolve();
      });
    });
    await requested;
    child.stdin.end();
    assert.notEqual(await stopped, 0);
  }
);
