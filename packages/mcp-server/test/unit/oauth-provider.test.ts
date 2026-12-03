import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { LocalOAuthProvider } from "../../src/http/oauth-provider.js";
import { SessionGrantStore } from "../../src/policy/session-grants.js";
import type { SessionGrant } from "../../src/policy/policy.js";

const resource = new URL("http://127.0.0.1:12345/mcp");
const redirectUri = "http://127.0.0.1:12346/callback";
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function setup(approve: () => Promise<SessionGrant | undefined>, now: () => number = Date.now) {
  const grants = new SessionGrantStore(now);
  const provider = new LocalOAuthProvider(resource, grants, approve, now);
  return { provider, grants };
}

async function register(provider: LocalOAuthProvider): Promise<OAuthClientInformationFull> {
  const registerClient = provider.clientsStore.registerClient;
  assert.ok(registerClient);
  return registerClient({
    client_name: "Unverified client",
    token_endpoint_auth_method: "none",
    redirect_uris: [redirectUri],
  });
}

async function authorize(provider: LocalOAuthProvider, client: OAuthClientInformationFull) {
  let redirect = "";
  const response = {
    once: () => response,
    off: () => response,
    writableEnded: false,
    redirect: (uri: string) => {
      redirect = uri;
    },
  } as Parameters<LocalOAuthProvider["authorize"]>[2];
  await provider.authorize(
    client,
    { redirectUri, resource, codeChallenge: challenge, state: "state" },
    response
  );
  const url = new URL(redirect);
  assert.equal(url.searchParams.get("state"), "state");
  const code = url.searchParams.get("code");
  assert.ok(code);
  return code;
}

describe("local OAuth grants", () => {
  it("issues a session grant only after approval and consumes the PKCE-bound code", async () => {
    const permissions: SessionGrant = { notes: "read" };
    const { provider, grants } = setup(async () => permissions);
    const client = await register(provider);
    const code = await authorize(provider, client);
    permissions.notes = "readwrite";
    const token = await provider.exchangeAuthorizationCode(
      client,
      code,
      verifier,
      redirectUri,
      resource
    );
    const metadata = await provider.verifyAccessToken(token.access_token);
    assert.equal(metadata.clientId, client.client_id);
    grants.bind(token.access_token, resource.href, "session");
    assert.deepEqual(grants.authorize(token.access_token, resource.href, "session"), {
      notes: "read",
    });
    await assert.rejects(
      provider.exchangeAuthorizationCode(client, code, verifier, redirectUri, resource)
    );
  });

  it("rejects absent approval, invalid redirects, clients, resources, and PKCE verifiers", async () => {
    const denied = setup(async () => undefined).provider;
    const client = await register(denied);
    await assert.rejects(authorize(denied, client), /approve/);
    const registerClient = denied.clientsStore.registerClient;
    assert.ok(registerClient);
    assert.throws(() =>
      registerClient({
        token_endpoint_auth_method: "none",
        redirect_uris: ["https://evil.example/callback"],
      })
    );
    const { provider } = setup(async () => ({ notes: "read" }));
    const first = await register(provider);
    const second = await register(provider);
    const wrongClient = await authorize(provider, first);
    await assert.rejects(
      provider.exchangeAuthorizationCode(second, wrongClient, verifier, redirectUri, resource)
    );
    const wrongVerifier = await authorize(provider, first);
    await assert.rejects(
      provider.exchangeAuthorizationCode(
        first,
        wrongVerifier,
        "b".repeat(43),
        redirectUri,
        resource
      )
    );
    const wrongResource = await authorize(provider, first);
    await assert.rejects(
      provider.exchangeAuthorizationCode(
        first,
        wrongResource,
        verifier,
        redirectUri,
        new URL("http://127.0.0.1:12345/other")
      )
    );
    const wrongRedirect = await authorize(provider, first);
    await assert.rejects(
      provider.exchangeAuthorizationCode(
        first,
        wrongRedirect,
        verifier,
        "http://127.0.0.1:1/",
        resource
      )
    );
  });

  it("expires codes and grants and limits revocation to the issuing client", async () => {
    let time = 1_000_000;
    const { provider } = setup(
      async () => ({ notes: "read" }),
      () => time
    );
    const first = await register(provider);
    const second = await register(provider);
    const expiredCode = await authorize(provider, first);
    time += 120_000;
    await assert.rejects(
      provider.exchangeAuthorizationCode(first, expiredCode, verifier, redirectUri, resource)
    );
    const code = await authorize(provider, first);
    const { access_token: token } = await provider.exchangeAuthorizationCode(
      first,
      code,
      verifier,
      redirectUri,
      resource
    );
    await provider.revokeToken(second, { token });
    await provider.verifyAccessToken(token);
    await provider.revokeToken(first, { token });
    await assert.rejects(provider.verifyAccessToken(token));
    const newCode = await authorize(provider, first);
    const next = await provider.exchangeAuthorizationCode(
      first,
      newCode,
      verifier,
      redirectUri,
      resource
    );
    time += 3_600_000;
    await assert.rejects(provider.verifyAccessToken(next.access_token));
  });

  it("refreshes within the approval and revokes everything with the approval", async () => {
    let time = 1_000_000;
    const { provider, grants } = setup(
      async () => ({ notes: "read" }),
      () => time
    );
    const client = await register(provider);
    const other = await register(provider);
    const code = await authorize(provider, client);
    const first = await provider.exchangeAuthorizationCode(
      client,
      code,
      verifier,
      redirectUri,
      resource
    );
    const refreshToken = first.refresh_token;
    assert.ok(refreshToken);
    const firstGrant = grants.inspect(first.access_token, resource.href);
    await assert.rejects(provider.exchangeRefreshToken(other, refreshToken), /Invalid refresh/);
    await assert.rejects(
      provider.exchangeRefreshToken(
        client,
        refreshToken,
        undefined,
        new URL("http://127.0.0.1:1/mcp")
      )
    );
    time += 3_600_000;
    await assert.rejects(provider.verifyAccessToken(first.access_token));
    const second = await provider.exchangeRefreshToken(
      client,
      refreshToken,
      ["mcp:tools"],
      resource
    );
    const third = await provider.exchangeRefreshToken(client, refreshToken);
    assert.equal(second.refresh_token, refreshToken);
    assert.equal(grants.inspect(second.access_token, resource.href).familyId, firstGrant.familyId);
    assert.equal(
      grants.inspect(second.access_token, resource.href).sessionExpiresAt,
      firstGrant.sessionExpiresAt
    );
    await provider.verifyAccessToken(second.access_token);
    const [approval] = provider.listApprovals();
    assert.ok(approval);
    assert.deepEqual(approval.permissions, { notes: "read" });
    assert.equal(provider.revokeApproval(approval.id), true);
    await assert.rejects(provider.verifyAccessToken(second.access_token));
    await assert.rejects(provider.verifyAccessToken(third.access_token));
    await assert.rejects(provider.exchangeRefreshToken(client, refreshToken));
    assert.equal(grants.list().length, 0);

    const again = await provider.exchangeAuthorizationCode(
      client,
      await authorize(provider, client),
      verifier,
      redirectUri,
      resource
    );
    time += 24 * 3_600_000;
    await assert.rejects(provider.exchangeRefreshToken(client, again.refresh_token ?? ""));
    assert.equal(provider.listApprovals().length, 0);
  });

  it("allows the user to revoke approval before the code is exchanged", async () => {
    const { provider } = setup(async () => ({ notes: "read" }));
    const client = await register(provider);
    const code = await authorize(provider, client);
    const [pending] = provider.listPendingExchanges();
    assert.ok(pending);
    assert.equal(pending.clientId, client.client_id);
    provider.revokePendingExchange(pending.id);
    await assert.rejects(
      provider.exchangeAuthorizationCode(client, code, verifier, redirectUri, resource)
    );
    assert.equal(provider.listPendingExchanges().length, 0);
  });
});

describe("LocalOAuthProvider client persistence", () => {
  it("restores saved registrations and drops invalid entries", async () => {
    let saved: OAuthClientInformationFull[] = [];
    const first = new LocalOAuthProvider(
      resource,
      new SessionGrantStore(),
      async () => undefined,
      Date.now,
      { saveClients: (clients) => (saved = clients) }
    );
    const client = await register(first);
    const restored = new LocalOAuthProvider(
      resource,
      new SessionGrantStore(),
      async () => undefined,
      Date.now,
      {
        savedClients: JSON.parse(
          JSON.stringify([
            ...saved,
            { ...client, client_id: "B".repeat(32), redirect_uris: ["https://example.com/cb"] },
            { client_id: "short" },
          ])
        ),
      }
    );
    assert.deepEqual(await restored.clientsStore.getClient(client.client_id), client);
    assert.equal(await restored.clientsStore.getClient("B".repeat(32)), undefined);
  });
});
