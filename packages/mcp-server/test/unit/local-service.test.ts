import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { ConfigSchema } from "../../src/config/schema.js";
import { ApprovalQueue } from "../../src/http/approval-queue.js";
import type { ApprovalDocument, ApprovalStorage } from "../../src/http/approval-store.js";
import { startLocalService } from "../../src/http/local-service.js";
import { Logger } from "../../src/util/logging.js";

describe("local OAuth and MCP integration", () => {
  it("refreshes persisted approval after restart without restoring old tokens or sessions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mcp-approval-restart-"));
    let document: ApprovalDocument = { version: 1, approvals: [] };
    const storage: ApprovalStorage = {
      load: async () => structuredClone(document),
      save: async (value) => {
        document = structuredClone(value);
      },
    };
    const logger = new Logger({ level: "error", redact: [] });
    const config = ConfigSchema.parse({ permissions: { default: "readwrite" } });
    const approvals = new ApprovalQueue();
    let service = await startLocalService({
      config,
      logger,
      approvals,
      approvalStorage: storage,
      clientsFile: join(directory, "clients.json"),
    });
    let running = true;
    let newClient: Client | undefined;
    try {
      const issuer = new URL("/", service.resource);
      const redirectUri = "http://127.0.0.1:49154/callback";
      const registration = await fetch(new URL("/register", issuer), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
      });
      assert.equal(registration.status, 201);
      const registered = await registration.json();
      const verifier = randomBytes(32).toString("base64url");
      const authorization = new URL("/authorize", issuer);
      authorization.search = new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        resource: service.resource.href,
      }).toString();
      const pendingRequest = new Promise<void>((resolve) => {
        const unsubscribe = approvals.onChange(() => {
          if (approvals.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const authorizationResponse = fetch(authorization, { redirect: "manual" });
      await pendingRequest;
      const pending = approvals.list()[0];
      assert.ok(pending);
      approvals.decide(pending.id, { notes: "readwrite" }, 24);
      const response = await authorizationResponse;
      const code = new URL(response.headers.get("location") ?? "").searchParams.get("code");
      assert.ok(code);
      const tokenEndpoint = new URL("/token", issuer);
      const exchange = await fetch(tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: registered.client_id,
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
          resource: service.resource.href,
        }),
      });
      assert.equal(exchange.status, 200);
      const token = await exchange.json();
      const oldClient = new Client({ name: "before-restart", version: "1" });
      const oldTransport = new StreamableHTTPClientTransport(service.resource, {
        requestInit: { headers: { Authorization: `Bearer ${token.access_token}` } },
      });
      await oldClient.connect(oldTransport);
      const oldSession = oldTransport.sessionId;
      assert.ok(oldSession);
      await oldClient.close();
      const port = Number(service.resource.port);
      await service.close();
      running = false;
      service = await startLocalService({
        config: ConfigSchema.parse({ permissions: { default: "read" } }),
        logger,
        approvals: new ApprovalQueue(),
        port,
        approvalStorage: storage,
        clientsFile: join(directory, "clients.json"),
      });
      running = true;
      const stale = await fetch(service.resource, {
        headers: { Authorization: `Bearer ${token.access_token}`, "Mcp-Session-Id": oldSession },
      });
      assert.equal(stale.status, 401);
      const refresh = await fetch(tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: registered.client_id,
          refresh_token: token.refresh_token,
          resource: service.resource.href,
        }),
      });
      assert.equal(refresh.status, 200);
      const refreshed = await refresh.json();
      newClient = new Client({ name: "after-restart", version: "1" });
      const newTransport = new StreamableHTTPClientTransport(service.resource, {
        requestInit: { headers: { Authorization: `Bearer ${refreshed.access_token}` } },
      });
      await newClient.connect(newTransport);
      assert.notEqual(newTransport.sessionId, oldSession);
      const { tools } = await newClient.listTools();
      assert.ok(tools.some((tool) => tool.name === "notes.list_notes"));
      assert.ok(!tools.some((tool) => tool.name === "notes.create_note"));
    } finally {
      await newClient?.close();
      if (running) await service.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("supports SDK client discovery, registration, PKCE, and an authorized MCP session", async () => {
    const approvals = new ApprovalQueue();
    const service = await startLocalService({
      config: ConfigSchema.parse({ permissions: { default: "readwrite" } }),
      logger: new Logger({ level: "error", redact: [] }),
      approvals,
    });
    const redirectUri = "http://127.0.0.1:49153/callback";
    let information: OAuthClientInformationMixed | undefined;
    let tokens: OAuthTokens | undefined;
    let verifier: string | undefined;
    let authorizationUrl: URL | undefined;
    const provider: OAuthClientProvider = {
      redirectUrl: redirectUri,
      clientMetadata: {
        client_name: "SDK OAuth test client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      },
      clientInformation: () => information,
      saveClientInformation: (value) => {
        information = value;
      },
      tokens: () => tokens,
      saveTokens: (value) => {
        tokens = value;
      },
      redirectToAuthorization: (url) => {
        authorizationUrl = url;
      },
      saveCodeVerifier: (value) => {
        verifier = value;
      },
      codeVerifier: () => {
        assert.ok(verifier);
        return verifier;
      },
      state: () => "sdk-client-state",
    };
    const first = new Client({ name: "sdk-oauth-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(service.resource, {
      authProvider: provider,
    });
    let client: Client | undefined;
    try {
      await assert.rejects(first.connect(transport), UnauthorizedError);
      assert.ok(authorizationUrl);
      const requestArrived = new Promise<void>((resolve) => {
        const unsubscribe = approvals.onChange(() => {
          if (approvals.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const responsePromise = fetch(authorizationUrl, { redirect: "manual" });
      await requestArrived;
      const [pending] = approvals.list();
      assert.ok(pending);
      assert.equal(pending.clientName, "SDK OAuth test client");
      approvals.decide(pending.id, { notes: "read" }, 24);
      const response = await responsePromise;
      assert.equal(response.status, 302);
      const callback = new URL(response.headers.get("location") ?? "");
      assert.equal(callback.searchParams.get("state"), "sdk-client-state");
      const code = callback.searchParams.get("code");
      assert.ok(code);
      await transport.finishAuth(code);
      assert.ok(tokens?.access_token);
      client = new Client({ name: "sdk-oauth-test", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(service.resource, { authProvider: provider })
      );
      const { tools } = await client.listTools();
      assert.ok(tools.some((tool) => tool.name === "notes.list_notes"));
      assert.ok(!tools.some((tool) => tool.name === "calendar.list_events"));
    } finally {
      await first.close();
      await client?.close();
      await service.close();
    }
  });

  it("requires explicit approval before issuing a session-bound token", async () => {
    const approvals = new ApprovalQueue();
    const service = await startLocalService({
      config: ConfigSchema.parse({ permissions: { default: "readwrite" } }),
      logger: new Logger({ level: "error", redact: [] }),
      approvals,
    });
    const issuer = new URL("/", service.resource);
    const redirectUri = "http://127.0.0.1:49151/callback";
    let client: Client | undefined;
    try {
      const unauthenticated = await fetch(service.resource);
      assert.equal(unauthenticated.status, 401);
      assert.match(unauthenticated.headers.get("www-authenticate") ?? "", /resource_metadata=/);
      const metadata = await fetch(new URL("/.well-known/oauth-protected-resource/mcp", issuer));
      assert.equal((await metadata.json()).resource, service.resource.href);
      const registration = await fetch(new URL("/register", issuer), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Unverified test client",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
        }),
      });
      assert.equal(registration.status, 201);
      const registered = await registration.json();
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const authorization = new URL("/authorize", issuer);
      authorization.search = new URLSearchParams({
        response_type: "code",
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code_challenge_method: "S256",
        code_challenge: challenge,
        resource: service.resource.href,
        state: "client-state",
      }).toString();
      const abandonedRequest = new Promise<void>((resolve) => {
        const unsubscribe = approvals.onChange(() => {
          if (approvals.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const controller = new AbortController();
      const abandoned = fetch(authorization, { redirect: "manual", signal: controller.signal });
      await abandonedRequest;
      const withdrawn = new Promise<void>((resolve) => {
        const unsubscribe = approvals.onChange(() => {
          if (!approvals.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      controller.abort();
      await assert.rejects(abandoned);
      await withdrawn;
      const requestArrived = new Promise<void>((resolve) => {
        const unsubscribe = approvals.onChange(() => {
          if (approvals.list().length) {
            unsubscribe();
            resolve();
          }
        });
      });
      const responsePromise = fetch(authorization, { redirect: "manual" });
      await requestArrived;
      const [pending] = approvals.list();
      assert.ok(pending);
      assert.equal(pending.clientName, "Unverified test client");
      approvals.decide(pending.id, { notes: "read" }, 24);
      const response = await responsePromise;
      assert.equal(response.status, 302);
      assert.equal(approvals.list().length, 0);
      const redirect = new URL(response.headers.get("location") ?? "");
      assert.equal(redirect.searchParams.get("state"), "client-state");
      const code = redirect.searchParams.get("code");
      assert.ok(code);
      const exchange = () =>
        fetch(new URL("/token", issuer), {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: registered.client_id,
            code,
            code_verifier: verifier,
            redirect_uri: redirectUri,
            resource: service.resource.href,
          }),
        });
      const tokenResponse = await exchange();
      assert.equal(tokenResponse.status, 200);
      const token = (await tokenResponse.json()).access_token;
      assert.equal((await exchange()).status, 400);
      client = new Client({ name: "test", version: "1" });
      const transport = new StreamableHTTPClientTransport(service.resource, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      await client.connect(transport);
      const tools = await client.listTools();
      assert.ok(tools.tools.some((tool) => tool.name === "notes.list_notes"));
      assert.ok(!tools.tools.some((tool) => tool.name === "calendar.list_events"));
      const revoke = await fetch(new URL("/revoke", issuer), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: registered.client_id, token }),
      });
      assert.equal(revoke.status, 200);
      assert.equal(
        (
          await fetch(service.resource, {
            headers: {
              Authorization: `Bearer ${token}`,
              "Mcp-Session-Id": transport.sessionId ?? "",
            },
          })
        ).status,
        401
      );
    } finally {
      await client?.close();
      await service.close();
    }
  });

  it("rejects browser-origin requests before processing enrollment", async () => {
    const approvals = new ApprovalQueue();
    const service = await startLocalService({
      config: ConfigSchema.parse({}),
      logger: new Logger({ level: "error", redact: [] }),
      approvals,
    });
    try {
      const response = await fetch(new URL("/register", service.resource), {
        method: "POST",
        headers: { Origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 403);
      assert.equal(approvals.list().length, 0);
    } finally {
      await service.close();
    }
  });
});
