import { createServer } from "node:http";
import { chmod } from "node:fs/promises";
import express from "express";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { mcpAuthMetadataRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { Config } from "../config/schema.js";
import type { runExecutor } from "../exec/executor.js";
import { SessionGrantStore } from "../policy/session-grants.js";
import type { Logger } from "../util/logging.js";
import { ApprovalQueue } from "./approval-queue.js";
import { McpHttpHandler } from "./mcp-handler.js";
import { LocalOAuthProvider } from "./oauth-provider.js";
import { WriteConfirmations } from "./write-confirmations.js";

export async function startLocalService(options: {
  config: Config;
  logger: Logger;
  approvals: ApprovalQueue;
  port?: number;
  privateSocket?: { path: string; publicPort: number };
  executor?: typeof runExecutor;
}) {
  const app = express();
  app.disable("x-powered-by");
  const listener = createServer(app);
  let resource: URL | undefined;
  let mcp: McpHttpHandler | undefined;
  app.use((req, res, next) => {
    if (!resource) {
      res.status(503).end();
    } else if (
      req.socket.remoteAddress !== (options.privateSocket ? undefined : "127.0.0.1") ||
      req.headers.host !== resource.host ||
      req.headers.origin !== undefined
    ) {
      res.status(403).json({ error: "Invalid request origin or host." });
    } else {
      res.setHeader("Cache-Control", "no-store");
      next();
    }
  });
  app.use("/mcp", (req, res) => {
    if (!mcp) {
      res.status(503).end();
      return;
    }
    // Express trims the mounted path; the MCP handler validates the original URL.
    req.url = req.originalUrl;
    void mcp.handle(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    const ready = () => {
      listener.off("error", reject);
      resolve();
    };
    if (options.privateSocket) listener.listen(options.privateSocket.path, ready);
    else listener.listen(options.port ?? 0, "127.0.0.1", ready);
  });
  const address = listener.address();
  if (!address || (!options.privateSocket && typeof address === "string")) {
    listener.close();
    throw new Error("Local service did not obtain a listener address.");
  }
  if (options.privateSocket) await chmod(options.privateSocket.path, 0o600);
  const port =
    options.privateSocket?.publicPort ?? (typeof address === "object" ? address.port : 0);
  resource = new URL(`http://127.0.0.1:${port}/mcp`);
  const issuer = new URL("/", resource);
  const grants = new SessionGrantStore();
  const confirmations = new WriteConfirmations();
  const provider = new LocalOAuthProvider(resource, grants, (request, signal) =>
    options.approvals.request(request, signal)
  );
  mcp = new McpHttpHandler(
    resource,
    options.config,
    options.logger,
    grants,
    confirmations,
    options.executor,
    options.privateSocket !== undefined
  );
  app.use(
    mcpAuthMetadataRouter({
      resourceServerUrl: resource,
      resourceName: "MCP AppleScript",
      scopesSupported: ["mcp:tools"],
      oauthMetadata: {
        issuer: issuer.href,
        authorization_endpoint: new URL("/authorize", issuer).href,
        token_endpoint: new URL("/token", issuer).href,
        registration_endpoint: new URL("/register", issuer).href,
        revocation_endpoint: new URL("/revoke", issuer).href,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp:tools"],
      },
    })
  );
  app.use("/register", clientRegistrationHandler({ clientsStore: provider.clientsStore }));
  app.use("/authorize", authorizationHandler({ provider }));
  app.use("/token", tokenHandler({ provider }));
  app.use("/revoke", revocationHandler({ provider }));

  return {
    resource,
    grants,
    confirmations,
    clientName: (id: string) => provider.clientName(id),
    listPendingExchanges: () => provider.listPendingExchanges(),
    revokePendingExchange: (id: string) => provider.revokePendingExchange(id),
    async close(): Promise<void> {
      options.approvals.close();
      confirmations.close();
      await mcp.close();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}
