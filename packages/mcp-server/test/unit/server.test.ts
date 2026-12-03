import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { createServer, ServerDeps } from "../../src/server.js";
import { ConfigSchema } from "../../src/config/schema.js";
import { Logger } from "../../src/util/logging.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SessionGrantStore } from "../../src/policy/session-grants.js";
import { WriteConfirmations } from "../../src/http/write-confirmations.js";

const silentLogger = new Logger({ level: "error", redact: [] });
const confirmation = new WriteConfirmations().forGrant("grant", "client", () => undefined);

function makeDeps(): ServerDeps {
  const config = ConfigSchema.parse({
    permissions: { apps: { notes: "read" } },
  });
  return {
    config,
    logger: silentLogger,
    confirmation,
  };
}

describe("createServer", () => {
  it("should create a server without error", () => {
    const server = createServer(makeDeps());
    assert.ok(server);
  });

  it("isolates discovery and rechecks a revoked session grant", async () => {
    const grants = new SessionGrantStore(() => 0);
    const { token, grantId } = grants.issue({
      clientId: "test",
      resource: "local",
      permissions: { notes: "read" },
      expiresAt: 1000,
    });
    grants.bind(token, "local", "session");
    const server = createServer({
      config: ConfigSchema.parse({ permissions: { default: "readwrite" } }),
      logger: silentLogger,
      confirmation,
      sessionGrant: () => grants.authorize(token, "local", "session"),
    });
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const { tools } = await client.listTools();
      assert.ok(tools.some((tool) => tool.name === "notes.list_notes"));
      assert.ok(!tools.some((tool) => tool.name === "calendar.list_events"));
      const allowed = await client.callTool({
        name: "notes.list_notes",
        arguments: { dryRun: true },
      });
      assert.notEqual(allowed.isError, true);
      grants.revoke(grantId);
      const denied = await client.callTool({
        name: "notes.list_notes",
        arguments: { dryRun: true },
      });
      assert.equal(denied.isError, true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
