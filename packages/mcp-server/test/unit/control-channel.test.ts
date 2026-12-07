import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ConfigSchema } from "../../src/config/schema.js";
import { ApprovalController } from "../../src/http/approval-controller.js";
import { ApprovalQueue } from "../../src/http/approval-queue.js";
import { attachControlChannel, createControlChannel } from "../../src/http/control-channel.js";
import { startLocalService } from "../../src/http/local-service.js";
import { Logger } from "../../src/util/logging.js";

describe("private app control channel", () => {
  it("requests storage during startup and rejects pending operations on disconnect", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      text += chunk;
    });
    let stopped = false;
    const channel = createControlChannel(input, output, () => {
      stopped = true;
    });
    const loading = channel.storage.load();
    const request = JSON.parse(text.trim());
    assert.equal(request.type, "approval-storage");
    assert.equal(request.operation, "load");
    input.write(
      `${JSON.stringify({
        type: "storage-result",
        id: request.id,
        ok: true,
        value: { version: 1, approvals: [] },
      })}\n`
    );
    assert.deepEqual(await loading, { version: 1, approvals: [] });

    const saving = channel.storage.save({ version: 1, approvals: [] });
    input.end();
    await assert.rejects(saving, /connection closed/);
    assert.equal(stopped, true);
  });

  it("only exposes structured approvals and stops when the app disconnects", async (t) => {
    const config = ConfigSchema.parse({ permissions: { apps: { notes: "read" } } });
    const approvals = new ApprovalQueue();
    const service = await startLocalService({
      config,
      approvals,
      logger: new Logger({ level: "error", redact: [] }),
    });
    const controller = new ApprovalController(service, approvals, config);
    let probeSignal: AbortSignal | undefined;
    t.mock.method(controller, "probe", (_app, signal) => {
      probeSignal = signal;
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    });
    const input = new PassThrough();
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      text += chunk;
    });
    let stopped = false;
    attachControlChannel(controller, input, output, () => {
      stopped = true;
    });
    try {
      const approval = approvals.request({
        clientName: "Unverified",
        clientId: "client",
        redirectUri: "http://127.0.0.1:1234/callback",
        resource: service.resource.href,
      });
      const [pending] = controller.snapshot().pending;
      assert.ok(pending);
      input.write(`${JSON.stringify({ id: "1", type: "snapshot" })}\n`);
      input.write(
        `${JSON.stringify({ id: "2", type: "decide", approvalId: pending.id, grant: { notes: "read" }, durationHours: 24 })}\n`
      );
      assert.deepEqual(await approval, { permissions: { notes: "read" }, durationHours: 24 });
      const messages = text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(messages[0].type, "ready");
      assert.equal(messages[1].result.pending[0].id, pending.id);
      assert.equal(messages[2].ok, true);
      assert.ok(!text.includes("access_token"));
      input.write(`${JSON.stringify({ id: "3", type: "probe", app: "notes" })}\n`);
      assert.ok(probeSignal);
      input.end();
      await new Promise<void>((resolve) => input.once("end", resolve));
      assert.equal(stopped, true);
      assert.equal(probeSignal.aborted, true);
    } finally {
      await service.close();
    }
  });
});
