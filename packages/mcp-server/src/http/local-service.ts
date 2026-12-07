import { createServer } from "node:http";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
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
import type { ApprovalStorage } from "./approval-store.js";
import { McpHttpHandler } from "./mcp-handler.js";
import { LocalOAuthProvider } from "./oauth-provider.js";
import { WriteConfirmations } from "./write-confirmations.js";

export async function startLocalService(options: {
  config: Config;
  logger: Logger;
  approvals: ApprovalQueue;
  port?: number;
  privateSocket?: { path: string; publicPort: number };
  clientsFile?: string;
  approvalStorage?: ApprovalStorage;
  onApprovalStorageFailure?: () => void;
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
  if (options.privateSocket) {
    try {
      await chmod(options.privateSocket.path, 0o600);
    } catch (error) {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      throw error;
    }
  }
  const port =
    options.privateSocket?.publicPort ?? (typeof address === "object" ? address.port : 0);
  resource = new URL(`http://127.0.0.1:${port}/mcp`);
  const issuer = new URL("/", resource);
  const grants = new SessionGrantStore();
  let saving = Promise.resolve();
  let clientSaveError: Error | undefined;
  const confirmations = new WriteConfirmations();
  const provider = new LocalOAuthProvider(
    resource,
    grants,
    (request, signal) => options.approvals.request(request, signal),
    Date.now,
    {
      diagnose: (event, data) => options.logger.warn(event, data),
      savedClients: options.clientsFile ? await loadClients(options.clientsFile) : undefined,
      saveClients: (clients) => {
        if (!options.clientsFile) return;
        saving = saving
          .then(() => saveClients(options.clientsFile as string, clients))
          .then(() => {
            clientSaveError = undefined;
          })
          .catch((error: unknown) => {
            clientSaveError = new Error("Saving OAuth client registrations failed.");
            options.logger.error("Saving OAuth clients failed", { error: String(error) });
          });
      },
      storage: options.approvalStorage,
      onStorageFailure: options.onApprovalStorageFailure,
      ensureClientsSaved: async () => {
        await saving;
        if (clientSaveError) throw clientSaveError;
      },
    }
  );
  try {
    await provider.restoreApprovals();
  } catch (error) {
    listener.close();
    throw error;
  }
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
      resourceName: "MCPmacosApps",
      scopesSupported: ["mcp:tools"],
      oauthMetadata: {
        issuer: issuer.href,
        authorization_endpoint: new URL("/authorize", issuer).href,
        token_endpoint: new URL("/token", issuer).href,
        registration_endpoint: new URL("/register", issuer).href,
        revocation_endpoint: new URL("/revoke", issuer).href,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp:tools"],
      },
    })
  );
  // Logs only the OAuth error code, never codes, tokens, or verifiers.
  app.use(["/register", "/authorize", "/token", "/revoke"], (req, res, next) => {
    const json = res.json.bind(res);
    let error: unknown;
    res.json = (body: unknown) => {
      if (body && typeof body === "object") error = (body as { error?: unknown }).error;
      return json(body);
    };
    res.once("finish", () => {
      const location = res.getHeader("location");
      if (typeof location === "string" && URL.canParse(location)) {
        error ??= new URL(location).searchParams.get("error") ?? undefined;
      }
      if (res.statusCode >= 400 || error !== undefined) {
        options.logger.warn("OAuth request failed", {
          endpoint: req.baseUrl,
          method: req.method,
          status: res.statusCode,
          error: typeof error === "string" ? error : null,
        });
      }
    });
    next();
  });
  // Requests reach the backend through one gateway, so per-IP keys are meaningless here.
  const rateLimit = { keyGenerator: () => "local" };
  app.use(
    "/register",
    clientRegistrationHandler({ clientsStore: provider.clientsStore, rateLimit })
  );
  app.use("/authorize", authorizationHandler({ provider, rateLimit }));
  app.use("/token", tokenHandler({ provider, rateLimit }));
  app.use("/revoke", revocationHandler({ provider, rateLimit }));

  return {
    resource,
    grants,
    confirmations,
    clientName: (id: string) => provider.clientName(id),
    listPendingExchanges: () => provider.listPendingExchanges(),
    listApprovals: () => provider.listApprovals(),
    revokeApproval: (id: string) => provider.revokeApproval(id),
    revokeAllApprovals: () => provider.revokeAllApprovals(),
    revokePendingExchange: (id: string) => provider.revokePendingExchange(id),
    async close(): Promise<void> {
      await saving;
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

async function loadClients(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

async function saveClients(file: string, clients: unknown[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, JSON.stringify(clients), { mode: 0o600 });
  await rename(temporary, file);
}
