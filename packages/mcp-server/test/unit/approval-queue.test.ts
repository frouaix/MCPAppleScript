import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApprovalQueue } from "../../src/http/approval-queue.js";
import type { SessionGrant } from "../../src/policy/policy.js";

const request = {
  clientName: "Untrusted\nclient",
  clientId: "client",
  redirectUri: "http://127.0.0.1:1234/callback",
  resource: "http://127.0.0.1:1235/mcp",
};

describe("user approval queue", () => {
  it("only grants after a separate decision and consumes that decision", async () => {
    const queue = new ApprovalQueue();
    const result = queue.request(request);
    const [pending] = queue.list();
    assert.ok(pending);
    assert.equal(pending.clientName, "Untrustedclient");
    const grant: SessionGrant = { notes: "read" };
    queue.decide(pending.id, grant, 24);
    grant.notes = "readwrite";
    assert.deepEqual(await result, { permissions: { notes: "read" }, durationHours: 24 });
    assert.deepEqual(queue.list(), []);
    assert.throws(() => queue.decide(pending.id, grant), /not found/);
  });

  it("rejects malformed grants without consuming the request and denies pending requests on close", async () => {
    const queue = new ApprovalQueue();
    const result = queue.request(request);
    const [pending] = queue.list();
    assert.ok(pending);
    const invalid = JSON.parse('{"notes":"readwrite","unrecognized":"read"}') as SessionGrant;
    assert.throws(() => queue.decide(pending.id, invalid));
    assert.equal(queue.list().length, 1);
    queue.close();
    assert.equal(await result, undefined);
    assert.equal(await queue.request(request), undefined);
  });

  it("withdraws requests whose client disconnects", async () => {
    const queue = new ApprovalQueue();
    const controller = new AbortController();
    const result = queue.request(request, controller.signal);
    const [pending] = queue.list();
    assert.ok(pending);
    controller.abort();
    assert.equal(await result, undefined);
    assert.throws(() => queue.decide(pending.id, { notes: "read" }), /not found/);
    assert.deepEqual(queue.list(), []);
  });
});
