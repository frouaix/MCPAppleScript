import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config/schema.js";
import type { runExecutor } from "../exec/executor.js";
import { SessionGrantStore } from "../policy/session-grants.js";
import { createServer } from "../server.js";
import type { Logger } from "../util/logging.js";
import { WriteConfirmations } from "./write-confirmations.js";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SESSIONS = 64;

interface Session {
  transport: StreamableHTTPServerTransport;
  grantId: string;
  familyId: string;
  token: string;
  timer?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
  requestSignals: Map<string | number, AbortController>;
}

/**
 * MCP endpoint only. OAuth and consent endpoints must be mounted separately.
 * The caller must bind the HTTP listener to 127.0.0.1.
 */
export class McpHttpHandler {
  private readonly sessions = new Map<string, Session>();
  private readonly unsubscribeRevocations: () => void;

  constructor(
    private readonly resource: URL,
    private readonly config: Config,
    private readonly logger: Logger,
    private readonly grants: SessionGrantStore,
    private readonly confirmations: WriteConfirmations,
    private readonly executor?: typeof runExecutor,
    private readonly privateSocket = false
  ) {
    if (
      resource.protocol !== "http:" ||
      resource.hostname !== "127.0.0.1" ||
      resource.pathname !== "/mcp" ||
      resource.search ||
      resource.hash ||
      resource.username ||
      resource.password
    ) {
      throw new Error("The MCP resource must be a loopback HTTP URL ending in /mcp.");
    }
    this.unsubscribeRevocations = grants.onRevocation((event) => {
      for (const grantId of event.grantIds) this.confirmations.cancelGrant(grantId);
      for (const [sessionId, session] of this.sessions) {
        const familyRevoked =
          event.familyId === session.familyId &&
          (event.reason === "family-revoked" || event.reason === "family-expired");
        const currentGrantRevoked =
          event.reason === "revoked" && event.grantIds.includes(session.grantId);
        if (familyRevoked || currentGrantRevoked) {
          void this.closeSession(sessionId, session).catch(() =>
            this.logger.error("Revoked session shutdown failed")
          );
        }
      }
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (
      req.socket.remoteAddress !== (this.privateSocket ? undefined : "127.0.0.1") ||
      req.url !== "/mcp" ||
      req.headers.host !== this.resource.host ||
      req.headers.origin !== undefined
    ) {
      this.respond(res, 403, "Invalid request origin or host.");
      return;
    }
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      this.respond(res, 405, "Method not allowed.");
      return;
    }
    const header = req.headers.authorization;
    const match = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i);
    if (!match?.[1]) {
      this.respond(res, 401, "Bearer token required.");
      return;
    }
    const token = match[1];
    let grantId: string;
    let familyId: string;
    let clientId: string;
    let sessionExpiresAt: number;
    try {
      ({ grantId, familyId, clientId, sessionExpiresAt } = this.grants.inspect(
        token,
        this.resource.href
      ));
    } catch {
      this.respond(res, 401, "Invalid bearer token.");
      return;
    }

    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await readBody(req);
      } catch {
        this.respond(res, 400, "Invalid or oversized request body.");
        return;
      }
    }

    const sessionHeader = req.headers["mcp-session-id"];
    if (typeof sessionHeader !== "string") {
      if (sessionHeader !== undefined || req.method !== "POST" || !isInitializeRequest(body)) {
        this.respond(res, 400, "Session ID required.");
        return;
      }
      if (this.sessions.size >= MAX_SESSIONS) {
        this.respond(res, 503, "Session limit reached.");
        return;
      }
      const sessionId = randomUUID();
      try {
        this.grants.bind(token, this.resource.href, sessionId);
      } catch {
        this.respond(res, 401, "Bearer token cannot start a session.");
        return;
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId });
      const session: Session = {
        transport,
        grantId,
        familyId,
        token,
        requestSignals: new Map(),
      };
      this.sessions.set(sessionId, session);
      transport.onclose = () => this.endSession(sessionId, session);
      this.scheduleExpiry(sessionId, session, sessionExpiresAt);
      try {
        const server = createServer({
          config: this.config,
          logger: this.logger,
          sessionGrant: () => this.grants.authorize(session.token, this.resource.href, sessionId),
          onAppUse: () => this.grants.recordUse(familyId),
          executor: this.executor,
          confirmation: this.confirmations.forGrant(
            grantId,
            clientId,
            (id) => session.requestSignals.get(id)?.signal
          ),
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        if (!transport.sessionId) await transport.close();
      } catch {
        await transport.close();
        this.fail(res);
      }
      return;
    }

    const session = this.sessions.get(sessionHeader);
    if (!session) {
      this.respond(res, 404, "Session not found.");
      return;
    }
    if (session.familyId !== familyId) {
      this.respond(res, 401, "Bearer token belongs to a different approval.");
      return;
    }
    try {
      this.grants.authorize(token, this.resource.href, sessionHeader);
    } catch {
      this.respond(res, 401, "Bearer token is not authorized for this session.");
      return;
    }
    session.token = token;
    session.grantId = grantId;
    const requestId = jsonRpcRequestId(body);
    if (requestId !== undefined) {
      if (session.requestSignals.has(requestId)) {
        this.respond(res, 400, "Duplicate request ID.");
        return;
      }
      const controller = new AbortController();
      session.requestSignals.set(requestId, controller);
      res.once("close", () => {
        if (!res.writableFinished) controller.abort();
        session.requestSignals.delete(requestId);
      });
    }
    try {
      await session.transport.handleRequest(req, res, body);
    } catch {
      this.fail(res);
    }
  }

  async revokeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Session not found.");
    this.grants.revokeFamily(session.familyId);
    await this.closeSession(sessionId, session);
  }

  async close(): Promise<void> {
    this.unsubscribeRevocations();
    await Promise.all(
      Array.from(this.sessions, ([sessionId, session]) => this.closeSession(sessionId, session))
    );
  }

  private closeSession(sessionId: string, session: Session): Promise<void> {
    if (!session.closing) {
      session.closing = session.transport
        .close()
        .finally(() => this.endSession(sessionId, session));
    }
    return session.closing;
  }

  // The grant may still serve other sessions, so ending one session only unbinds it.
  private endSession(sessionId: string, session: Session): void {
    if (session.timer) clearTimeout(session.timer);
    this.sessions.delete(sessionId);
    for (const controller of session.requestSignals.values()) controller.abort();
    session.requestSignals.clear();
    this.grants.unbind(session.familyId, sessionId);
  }

  private scheduleExpiry(sessionId: string, session: Session, expiresAt: number): void {
    const remaining = expiresAt - Date.now();
    const delay = Math.min(Math.max(remaining, 0), 2_147_483_647);
    session.timer = setTimeout(() => {
      if (Date.now() < expiresAt) {
        this.scheduleExpiry(sessionId, session, expiresAt);
      } else {
        void this.revokeSession(sessionId).catch(() => this.logger.error("Session expiry failed"));
      }
    }, delay);
    session.timer.unref();
  }

  private respond(res: ServerResponse, status: number, message: string): void {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };
    if (status === 401) {
      const metadata = new URL("/.well-known/oauth-protected-resource/mcp", this.resource);
      headers["WWW-Authenticate"] = `Bearer resource_metadata="${metadata.href}"`;
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify({ error: message }));
  }

  private fail(res: ServerResponse): void {
    this.logger.error("MCP HTTP request failed");
    if (res.headersSent) res.destroy();
    else this.respond(res, 500, "MCP request failed.");
  }
}

function jsonRpcRequestId(body: unknown): string | number | undefined {
  if (typeof body !== "object" || body === null || !("id" in body)) return undefined;
  return typeof body.id === "string" || typeof body.id === "number" ? body.id : undefined;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_BODY_BYTES) throw new Error("Request too large.");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}
