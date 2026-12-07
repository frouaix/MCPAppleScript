import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ConfigSchema } from "../../src/config/schema.js";
import { ApprovalController } from "../../src/http/approval-controller.js";
import { ApprovalQueue } from "../../src/http/approval-queue.js";
import { startLocalService } from "../../src/http/local-service.js";
import { Logger } from "../../src/util/logging.js";

describe("local approval controller", () => {
  it("does not grant above the configured app ceiling and can revoke all access", async () => {
    const config = ConfigSchema.parse({
      permissions: { default: "off", apps: { notes: "read", calendar: "readwrite" } },
    });
    const approvals = new ApprovalQueue();
    const service = await startLocalService({
      config,
      approvals,
      logger: new Logger({ level: "error", redact: [] }),
    });
    const controller = new ApprovalController(service, approvals, config);
    try {
      const request = approvals.request({
        clientName: "Unverified",
        clientId: "client",
        redirectUri: "http://127.0.0.1:1234/callback",
        resource: service.resource.href,
      });
      const [pending] = controller.snapshot().pending;
      assert.ok(pending);
      assert.throws(() => controller.decide(pending.id, { notes: "readwrite" }), /ceiling/);
      controller.decide(pending.id, { notes: "read" }, 24);
      assert.deepEqual(await request, { permissions: { notes: "read" }, durationHours: 24 });
      const grant = service.grants.issue({
        clientId: "client",
        resource: service.resource.href,
        permissions: { notes: "read" },
        expiresAt: Date.now() + 60_000,
      });
      assert.equal(service.grants.list().length, 1);
      await controller.revokeAll();
      assert.equal(service.grants.list().length, 0);
      assert.throws(() => service.grants.inspect(grant.token, service.resource.href));
    } finally {
      await service.close();
    }
  });
});
