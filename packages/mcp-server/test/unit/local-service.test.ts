import { createHash, randomBytes } from "node:crypto";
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
import { startLocalService } from "../../src/http/local-service.js";
import { Logger } from "../../src/util/logging.js";

describe("local OAuth and MCP integration", () => {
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
      approvals.decide(pending.id, { notes: "read" });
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
      approvals.decide(pending.id, { notes: "read" });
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
