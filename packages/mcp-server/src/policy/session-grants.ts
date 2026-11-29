import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { AppNameSchema, PermissionSchema } from "../config/schema.js";
import { PolicyDeniedError } from "../util/errors.js";
import type { SessionGrant } from "./policy.js";

const grantSchema = z.record(AppNameSchema, PermissionSchema);
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const MAX_GRANTS = 64;
// A client may share one access token between several processes, each with its own session.
const MAX_SESSIONS_PER_GRANT = 8;

interface GrantRecord {
  id: string;
  clientId: string;
  resource: string;
  permissions: SessionGrant;
  expiresAt: number;
  sessionIds: Set<string>;
}

/**
 * In-memory bearer grants. The OAuth flow must call issue only after user approval.
 * The transport must authenticate every request and bind one grant to one session.
 */
export class SessionGrantStore {
  private readonly grants = new Map<string, GrantRecord>();
  private readonly revocationListeners = new Set<(grantId: string) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(input: {
    clientId: string;
    resource: string;
    permissions: SessionGrant;
    expiresAt: number;
  }): { token: string; grantId: string } {
    if (!input.clientId || !input.resource || !Number.isSafeInteger(input.expiresAt)) {
      throw new Error("A client, resource, and finite expiry are required.");
    }
    if (input.expiresAt <= this.now()) throw new Error("Grant expiry must be in the future.");
    this.pruneExpired();
    if (this.grants.size >= MAX_GRANTS) throw new Error("Session grant limit reached.");
    const permissions = Object.freeze(grantSchema.parse(input.permissions));
    const token = randomBytes(32).toString("base64url");
    const grantId = randomBytes(16).toString("base64url");
    this.grants.set(this.digest(token), {
      id: grantId,
      clientId: input.clientId,
      resource: input.resource,
      permissions,
      expiresAt: input.expiresAt,
      sessionIds: new Set(),
    });
    return { token, grantId };
  }

  bind(token: string, resource: string, sessionId: string): void {
    if (!sessionId) throw new PolicyDeniedError("A session ID is required.");
    const grant = this.requireGrant(token, resource);
    if (grant.sessionIds.size >= MAX_SESSIONS_PER_GRANT) {
      throw new PolicyDeniedError("This grant has reached its session limit.");
    }
    grant.sessionIds.add(sessionId);
  }

  unbind(grantId: string, sessionId: string): void {
    for (const grant of this.grants.values()) {
      if (grant.id === grantId) grant.sessionIds.delete(sessionId);
    }
  }

  inspect(
    token: string,
    resource: string
  ): {
    grantId: string;
    clientId: string;
    expiresAt: number;
  } {
    const grant = this.requireGrant(token, resource);
    return { grantId: grant.id, clientId: grant.clientId, expiresAt: grant.expiresAt };
  }

  authorize(token: string, resource: string, sessionId: string): SessionGrant {
    const grant = this.requireGrant(token, resource);
    if (!sessionId || !grant.sessionIds.has(sessionId)) {
      throw new PolicyDeniedError("The token is not authorized for this session.");
    }
    return grant.permissions;
  }

  revoke(grantId: string): void {
    for (const [digest, grant] of this.grants) {
      if (grant.id === grantId) {
        this.grants.delete(digest);
        for (const listener of this.revocationListeners) listener(grantId);
        return;
      }
    }
  }

  onRevocation(listener: (grantId: string) => void): () => void {
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }

  list(): ReadonlyArray<{
    grantId: string;
    clientId: string;
    resource: string;
    permissions: SessionGrant;
    expiresAt: number;
    sessionIds: string[];
  }> {
    this.pruneExpired();
    return Array.from(this.grants.values(), (grant) => ({
      grantId: grant.id,
      clientId: grant.clientId,
      resource: grant.resource,
      permissions: grant.permissions,
      expiresAt: grant.expiresAt,
      sessionIds: [...grant.sessionIds],
    }));
  }

  revokeToken(token: string, resource: string, clientId: string): void {
    try {
      const grant = this.requireGrant(token, resource);
      if (grant.clientId === clientId) this.revoke(grant.id);
    } catch (error) {
      if (!(error instanceof PolicyDeniedError)) throw error;
    }
  }

  private requireGrant(token: string, resource: string): GrantRecord {
    if (!tokenPattern.test(token)) throw new PolicyDeniedError("Invalid bearer token.");
    const digest = this.digest(token);
    const grant = this.grants.get(digest);
    if (!grant) throw new PolicyDeniedError("Invalid or revoked bearer token.");
    if (grant.expiresAt <= this.now()) {
      this.revoke(grant.id);
      throw new PolicyDeniedError("Bearer token expired.");
    }
    if (grant.resource !== resource) throw new PolicyDeniedError("Bearer token audience mismatch.");
    return grant;
  }

  private pruneExpired(): void {
    for (const grant of this.grants.values()) {
      if (grant.expiresAt <= this.now()) this.revoke(grant.id);
    }
  }

  private digest(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
}
