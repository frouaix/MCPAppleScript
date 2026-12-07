import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { LocalOAuthProvider } from "../../src/http/oauth-provider.js";
import { SessionGrantStore } from "../../src/policy/session-grants.js";
import type { SessionGrant } from "../../src/policy/policy.js";
import type { ApprovalDocument, ApprovalStorage } from "../../src/http/approval-store.js";

const resource = new URL("http://127.0.0.1:12345/mcp");
const redirectUri = "http://127.0.0.1:12346/callback";
const verifier = "a".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function setup(approve: () => Promise<SessionGrant | undefined>, now: () => number = Date.now) {
  const grants = new SessionGrantStore(now);
  const provider = new LocalOAuthProvider(
    resource,
    grants,
    async () => {
      const permissions = await approve();
      return permissions && { permissions, durationHours: 24 };
    },
    now
  );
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
    assert.equal(await provider.revokeApproval(approval.id), true);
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

  describe("persistent approval lifecycle", () => {
    for (const durationHours of [24, 168, 720] as const) {
      it(`restores a ${durationHours}-hour approval without restoring access tokens`, async () => {
        let time = 1_000_000;
        let document: ApprovalDocument = { version: 1, approvals: [] };
        let clients: OAuthClientInformationFull[] = [];
        const storage: ApprovalStorage = {
          load: async () => structuredClone(document),
          save: async (value) => {
            document = structuredClone(value);
          },
        };
        const createProvider = (savedClients: OAuthClientInformationFull[]) =>
          new LocalOAuthProvider(
            resource,
            new SessionGrantStore(() => time),
            async () => ({ permissions: { notes: "read" }, durationHours }),
            () => time,
            {
              storage,
              savedClients,
              saveClients: (value) => {
                clients = value;
              },
            }
          );
        const original = createProvider([]);
        await original.restoreApprovals();
        const client = await register(original);
        const tokens = await original.exchangeAuthorizationCode(
          client,
          await authorize(original, client),
          verifier,
          redirectUri,
          resource
        );
        assert.equal(document.approvals[0]?.expiresAt, time + durationHours * 3_600_000);
        assert.ok(!JSON.stringify(document).includes(tokens.refresh_token ?? "missing"));
        assert.ok(!JSON.stringify(document).includes(tokens.access_token));

        time += 60_000;
        const restored = createProvider(clients);
        await restored.restoreApprovals();
        await assert.rejects(restored.verifyAccessToken(tokens.access_token));
        const renewed = await restored.exchangeRefreshToken(
          client,
          tokens.refresh_token ?? "",
          [],
          resource
        );
        await restored.verifyAccessToken(renewed.access_token);
        assert.equal(restored.listApprovals()[0]?.expiresAt, 1_000_000 + durationHours * 3_600_000);
        assert.equal(await restored.revokeApproval(restored.listApprovals()[0]?.id ?? ""), true);
        const afterRevoke = createProvider(clients);
        await afterRevoke.restoreApprovals();
        await assert.rejects(afterRevoke.exchangeRefreshToken(client, tokens.refresh_token ?? ""));
      });
    }

    it("fails closed when durable revocation cannot be saved", async () => {
      let document: ApprovalDocument = { version: 1, approvals: [] };
      let failSave = false;
      const storage: ApprovalStorage = {
        load: async () => structuredClone(document),
        save: async (value) => {
          if (failSave) throw new Error("storage unavailable");
          document = structuredClone(value);
        },
      };
      const grants = new SessionGrantStore();
      const provider = new LocalOAuthProvider(
        resource,
        grants,
        async () => ({ permissions: { notes: "read" }, durationHours: 24 }),
        Date.now,
        { storage }
      );
      await provider.restoreApprovals();
      const client = await register(provider);
      const token = await provider.exchangeAuthorizationCode(
        client,
        await authorize(provider, client),
        verifier,
        redirectUri,
        resource
      );
      failSave = true;
      await assert.rejects(provider.revokeApproval(provider.listApprovals()[0]?.id ?? ""));
      await assert.rejects(provider.verifyAccessToken(token.access_token));
      await assert.rejects(provider.exchangeRefreshToken(client, token.refresh_token ?? ""));
      assert.equal(document.approvals.length, 1);
    });

    it("does not persist or evict approvals when the access grant limit is reached", async () => {
      let document: ApprovalDocument = { version: 1, approvals: [] };
      const storage: ApprovalStorage = {
        load: async () => structuredClone(document),
        save: async (value) => {
          document = structuredClone(value);
        },
      };
      const grants = new SessionGrantStore();
      const provider = new LocalOAuthProvider(
        resource,
        grants,
        async () => ({ permissions: { notes: "read" }, durationHours: 24 }),
        Date.now,
        { storage }
      );
      await provider.restoreApprovals();
      const client = await register(provider);
      const tokens = [];
      for (let i = 0; i < 16; i++) {
        tokens.push(
          await provider.exchangeAuthorizationCode(
            client,
            await authorize(provider, client),
            verifier,
            redirectUri,
            resource
          )
        );
      }
      let fillerGrant = "";
      for (let i = 0; i < 48; i++) {
        fillerGrant = grants.issue({
          clientId: client.client_id,
          resource: resource.href,
          permissions: { notes: "read" },
          expiresAt: Date.now() + 60_000,
        }).grantId;
      }
      const saved = structuredClone(document);
      await assert.rejects(
        provider.exchangeAuthorizationCode(
          client,
          await authorize(provider, client),
          verifier,
          redirectUri,
          resource
        ),
        /grant limit/
      );
      assert.deepEqual(document, saved);
      assert.equal(provider.listApprovals().length, 16);
      const first = tokens[0];
      assert.ok(first);
      await provider.verifyAccessToken(first.access_token);
      grants.revoke(fillerGrant);
      await provider.exchangeRefreshToken(client, first.refresh_token ?? "");
    });

    it("revokes a newly issued access grant if saving its approval fails", async () => {
      const grants = new SessionGrantStore();
      const provider = new LocalOAuthProvider(
        resource,
        grants,
        async () => ({ permissions: { notes: "read" }, durationHours: 24 }),
        Date.now,
        {
          storage: {
            load: async () => ({ version: 1, approvals: [] }),
            save: async () => {
              throw new Error("storage failed");
            },
          },
        }
      );
      await provider.restoreApprovals();
      const client = await register(provider);
      await assert.rejects(
        provider.exchangeAuthorizationCode(
          client,
          await authorize(provider, client),
          verifier,
          redirectUri,
          resource
        ),
        /storage failed/
      );
      assert.equal(grants.list().length, 0);
    });

    it("serializes concurrent issuance and durable revoke-all", async () => {
      let document: ApprovalDocument = { version: 1, approvals: [] };
      const storage: ApprovalStorage = {
        load: async () => structuredClone(document),
        save: async (value) => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          document = structuredClone(value);
        },
      };
      const provider = new LocalOAuthProvider(
        resource,
        new SessionGrantStore(),
        async () => ({ permissions: { notes: "read" }, durationHours: 24 }),
        Date.now,
        { storage }
      );
      await provider.restoreApprovals();
      const client = await register(provider);
      const first = await authorize(provider, client);
      const second = await authorize(provider, client);
      const tokens = await Promise.all(
        [first, second].map((code) =>
          provider.exchangeAuthorizationCode(client, code, verifier, redirectUri, resource)
        )
      );
      assert.equal(document.approvals.length, 2);
      await provider.revokeAllApprovals();
      assert.equal(document.approvals.length, 0);
      for (const token of tokens) {
        await assert.rejects(provider.exchangeRefreshToken(client, token.refresh_token ?? ""));
        await assert.rejects(provider.verifyAccessToken(token.access_token));
      }
    });

    it("retains a registered client while its approval is being issued", async () => {
      let document: ApprovalDocument = { version: 1, approvals: [] };
      let clients: OAuthClientInformationFull[] = [];
      let block = false;
      let unblock!: () => void;
      let started!: () => void;
      const waiting = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const storage: ApprovalStorage = {
        load: async () => {
          if (block) {
            started();
            await waiting;
          }
          return structuredClone(document);
        },
        save: async (value) => {
          document = structuredClone(value);
        },
      };
      const provider = new LocalOAuthProvider(
        resource,
        new SessionGrantStore(),
        async () => ({ permissions: { notes: "read" }, durationHours: 24 }),
        Date.now,
        {
          storage,
          saveClients: (value) => {
            clients = value;
          },
        }
      );
      await provider.restoreApprovals();
      const client = await register(provider);
      for (let i = 1; i < 64; i++) await register(provider);
      const code = await authorize(provider, client);
      await register(provider);
      assert.ok(await provider.clientsStore.getClient(client.client_id));
      block = true;
      const exchange = provider.exchangeAuthorizationCode(
        client,
        code,
        verifier,
        redirectUri,
        resource
      );
      await entered;
      await register(provider);
      assert.ok(await provider.clientsStore.getClient(client.client_id));
      unblock();
      const token = await exchange;
      const restored = new LocalOAuthProvider(
        resource,
        new SessionGrantStore(),
        async () => undefined,
        Date.now,
        { storage, savedClients: clients }
      );
      block = false;
      await restored.restoreApprovals();
      await restored.exchangeRefreshToken(client, token.refresh_token ?? "");
    });

    it("does not extend approval expiry on refresh or restore", async () => {
      let time = 1_000_000;
      let document: ApprovalDocument = { version: 1, approvals: [] };
      let clients: OAuthClientInformationFull[] = [];
      const storage: ApprovalStorage = {
        load: async () => structuredClone(document),
        save: async (value) => {
          document = structuredClone(value);
        },
      };
      const original = new LocalOAuthProvider(
        resource,
        new SessionGrantStore(() => time),
        async () => ({ permissions: { notes: "read" }, durationHours: 24 }),
        () => time,
        {
          storage,
          saveClients: (value) => {
            clients = value;
          },
        }
      );
      await original.restoreApprovals();
      const client = await register(original);
      const token = await original.exchangeAuthorizationCode(
        client,
        await authorize(original, client),
        verifier,
        redirectUri,
        resource
      );
      time += 24 * 3_600_000 - 1;
      await original.exchangeRefreshToken(client, token.refresh_token ?? "");
      time += 1;
      const restored = new LocalOAuthProvider(
        resource,
        new SessionGrantStore(() => time),
        async () => undefined,
        () => time,
        { storage, savedClients: clients }
      );
      await restored.restoreApprovals();
      assert.equal(document.approvals.length, 0);
      await assert.rejects(restored.exchangeRefreshToken(client, token.refresh_token ?? ""));
    });

    it("rejects malformed, orphaned and unexpectedly modified storage", async () => {
      let document: unknown = { version: 1, approvals: [] };
      const storage: ApprovalStorage = {
        load: async () => structuredClone(document),
        save: async (value) => {
          document = structuredClone(value);
        },
      };
      const provider = new LocalOAuthProvider(
        resource,
        new SessionGrantStore(),
        async () => ({ permissions: { notes: "read" }, durationHours: 24 }),
        Date.now,
        { storage }
      );
      document = { version: 2, approvals: [] };
      await assert.rejects(provider.restoreApprovals());
      document = { version: 1, approvals: [] };
      await provider.restoreApprovals();
      const client = await register(provider);
      const token = await provider.exchangeAuthorizationCode(
        client,
        await authorize(provider, client),
        verifier,
        redirectUri,
        resource
      );
      const stored = document as ApprovalDocument;
      assert.ok(stored.approvals[0]);
      stored.approvals[0].permissions.notes = "readwrite";
      await assert.rejects(provider.exchangeRefreshToken(client, token.refresh_token ?? ""));
      await assert.rejects(provider.verifyAccessToken(token.access_token));
      const orphaned = new LocalOAuthProvider(
        resource,
        new SessionGrantStore(),
        async () => undefined,
        Date.now,
        { storage }
      );
      await assert.rejects(orphaned.restoreApprovals(), /unknown client/);
    });
  });
});
