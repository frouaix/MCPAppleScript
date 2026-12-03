import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Config } from "../../src/config/schema.js";
import { McpHttpHandler } from "../../src/http/mcp-handler.js";
import { WriteConfirmations } from "../../src/http/write-confirmations.js";
import type { SessionGrant } from "../../src/policy/policy.js";
import { SessionGrantStore } from "../../src/policy/session-grants.js";
import { Logger } from "../../src/util/logging.js";

export async function httpFixture(config: Config) {
  let handler: McpHttpHandler;
  const listener = createServer((req, res) => void handler.handle(req, res));
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing listener address");
  const resource = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const grants = new SessionGrantStore();
  const confirmations = new WriteConfirmations();
  const unsubscribe = confirmations.onChange(() => {
    for (const request of confirmations.list()) confirmations.decide(request.id, false);
  });
  handler = new McpHttpHandler(
    resource,
    config,
    new Logger({ level: "error", redact: [] }),
    grants,
    confirmations
  );
  const clients: Client[] = [];
  return {
    async connect(permissions: SessionGrant): Promise<Client> {
      const { token } = grants.issue({
        clientId: "test-client",
        resource: resource.href,
        permissions,
        expiresAt: Date.now() + 60_000,
      });
      const client = new Client({ name: "test-client", version: "1" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(resource, {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        })
      );
      return client;
    },
    async close(): Promise<void> {
      await Promise.all(clients.map((client) => client.close()));
      unsubscribe();
      confirmations.close();
      await handler.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}
