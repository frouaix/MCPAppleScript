/**
 * Explicitly opted-in real-app reads. Uses isolated configuration; never writes app data.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { AppNameSchema, ConfigSchema } from "../../src/config/schema.js";
import { httpFixture } from "./http-fixture.js";

describe("E2E app reads", { skip: process.env.CI || process.env.MACOS_APPS_E2E !== "1" }, () => {
  let fixture: Awaited<ReturnType<typeof httpFixture>>;
  let client: Client;

  before(async () => {
    fixture = await httpFixture(
      ConfigSchema.parse({
        permissions: { default: "readwrite" },
        finder: { allowedPaths: [homedir()] },
        logging: { level: "error" },
      })
    );
    client = await fixture.connect(
      Object.fromEntries(AppNameSchema.options.map((app) => [app, "read"]))
    );
  });

  after(async () => {
    await fixture?.close();
  });

  for (const app of AppNameSchema.options) {
    it(`${app}: reads real containers through a read-only grant`, async () => {
      const result = await client.callTool({ name: "app.list_containers", arguments: { app } });
      assert.ok(
        !result.isError,
        `${app} container read failed; check Automation consent and adapter support`
      );
      assert.ok(Array.isArray(result.content));
      const first = result.content[0];
      assert.ok(first && first.type === "text");
      assert.ok(Array.isArray(JSON.parse(first.text)), "Expected a container array, not raw text");
    });
  }

  it("denies writes even though the global ceiling allows them", async () => {
    const result = await client.callTool({
      name: "app.create",
      arguments: { app: "notes", properties: { title: "Not created" } },
    });
    assert.equal(result.isError, true);
  });
});
