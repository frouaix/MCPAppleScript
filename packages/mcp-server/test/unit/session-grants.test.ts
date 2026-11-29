import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionGrantStore } from "../../src/policy/session-grants.js";
import { PolicyDeniedError } from "../../src/util/errors.js";

describe("session bearer grants", () => {
  it("binds a token to a bounded set of sessions and one resource", () => {
    const store = new SessionGrantStore(() => 1000);
    const permissions = { notes: "read" as const };
    const first = store.issue({
      clientId: "one",
      resource: "http://127.0.0.1:1234/mcp",
      permissions,
      expiresAt: 2000,
    });
    const second = store.issue({
      clientId: "two",
      resource: "http://127.0.0.1:1234/mcp",
      permissions: { calendar: "readwrite" },
      expiresAt: 2000,
    });
    assert.notEqual(first.token, second.token);
    store.bind(first.token, "http://127.0.0.1:1234/mcp", "session-one");
    store.bind(second.token, "http://127.0.0.1:1234/mcp", "session-two");
    assert.deepEqual(store.authorize(first.token, "http://127.0.0.1:1234/mcp", "session-one"), {
      notes: "read",
    });
    assert.throws(
      () => store.authorize(first.token, "http://127.0.0.1:1234/mcp", "session-two"),
      PolicyDeniedError
    );
    for (let i = 1; i < 8; i++) store.bind(first.token, "http://127.0.0.1:1234/mcp", `extra-${i}`);
    assert.throws(() => store.bind(first.token, "http://127.0.0.1:1234/mcp", "one-too-many"));
    assert.throws(() => store.authorize(second.token, "http://127.0.0.1:9999/mcp", "session-two"));
  });

  it("rejects expired, revoked and malformed tokens", () => {
    let now = 1000;
    const store = new SessionGrantStore(() => now);
    const input = {
      clientId: "one",
      resource: "local",
      permissions: { notes: "read" as const },
      expiresAt: 2000,
    };
    const expired = store.issue(input);
    store.bind(expired.token, "local", "session");
    now = 2000;
    assert.throws(() => store.authorize(expired.token, "local", "session"), PolicyDeniedError);
    now = 1000;
    const revoked = store.issue(input);
    store.bind(revoked.token, "local", "session");
    store.revoke(revoked.grantId);
    assert.throws(() => store.authorize(revoked.token, "local", "session"), PolicyDeniedError);
    assert.throws(() => store.bind("not-a-token", "local", "session"), PolicyDeniedError);
    assert.throws(() => store.issue({ ...input, expiresAt: now }));
  });

  it("freezes issued permissions independently of caller mutations", () => {
    const store = new SessionGrantStore(() => 0);
    const permissions: { notes: "read" | "readwrite" } = { notes: "read" };
    const { token } = store.issue({
      clientId: "one",
      resource: "local",
      permissions,
      expiresAt: 1,
    });
    permissions.notes = "readwrite";
    store.bind(token, "local", "session");
    const grant = store.authorize(token, "local", "session");
    assert.equal(grant.notes, "read");
    assert.ok(Object.isFrozen(grant));
  });

  it("rejects malformed or unknown app grants rather than issuing a credential", () => {
    const store = new SessionGrantStore(() => 0);
    for (const permissions of [
      JSON.parse('{"notes":"admin"}'),
      JSON.parse('{"unrecognized":"read"}'),
    ]) {
      assert.throws(() =>
        store.issue({ clientId: "one", resource: "local", permissions, expiresAt: 1 })
      );
    }
  });
});
