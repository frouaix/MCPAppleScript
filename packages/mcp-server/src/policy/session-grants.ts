import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { AppNameSchema, PermissionSchema } from "../config/schema.js";
import { PolicyDeniedError } from "../util/errors.js";
import type { SessionGrant } from "./policy.js";

const grantSchema = z.record(AppNameSchema, PermissionSchema);
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const MAX_GRANTS = 64;
// A client may share one access token between several processes, each with its own session.
const MAX_SESSIONS_PER_FAMILY = 8;

interface GrantRecord {
  id: string;
  familyId: string;
  clientId: string;
  resource: string;
  permissions: SessionGrant;
  expiresAt: number;
}

interface GrantFamily {
  id: string;
  clientId: string;
  resource: string;
  permissions: SessionGrant;
  expiresAt: number;
  sessionIds: Set<string>;
  lastUsedAt?: number;
}

export interface GrantRevocation {
  familyId: string;
  grantIds: string[];
  reason: "revoked" | "expired" | "family-revoked" | "family-expired";
}

/**
 * In-memory bearer grants. The OAuth flow must call issue only after user approval.
 * The transport must authenticate every request and bind each session to one grant family.
 */
export class SessionGrantStore {
  private readonly grants = new Map<string, GrantRecord>();
  private readonly families = new Map<string, GrantFamily>();
  private readonly revocationListeners = new Set<(event: GrantRevocation) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(input: {
    clientId: string;
    resource: string;
    permissions: SessionGrant;
    expiresAt: number;
    familyId?: string;
    familyExpiresAt?: number;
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
    const familyId = input.familyId ?? grantId;
    const familyExpiresAt = input.familyExpiresAt ?? input.expiresAt;
    if (!Number.isSafeInteger(familyExpiresAt) || familyExpiresAt < input.expiresAt) {
      throw new Error("Grant family expiry must be finite and at least as long as its token.");
    }
    const family = this.families.get(familyId);
    if (
      family &&
      (family.clientId !== input.clientId ||
        family.resource !== input.resource ||
        family.expiresAt !== familyExpiresAt ||
        !samePermissions(family.permissions, permissions))
    ) {
      throw new Error("A grant family cannot change its client, resource, expiry, or permissions.");
    }
    if (!family) {
      this.families.set(familyId, {
        id: familyId,
        clientId: input.clientId,
        resource: input.resource,
        permissions,
        expiresAt: familyExpiresAt,
        sessionIds: new Set(),
      });
    }
    this.grants.set(this.digest(token), {
      id: grantId,
      familyId,
      clientId: input.clientId,
      resource: input.resource,
      permissions,
      expiresAt: input.expiresAt,
    });
    return { token, grantId };
  }

  bind(token: string, resource: string, sessionId: string): void {
    if (!sessionId) throw new PolicyDeniedError("A session ID is required.");
    const grant = this.requireGrant(token, resource);
    const family = this.requireFamily(grant.familyId);
    if (!family.sessionIds.has(sessionId) && family.sessionIds.size >= MAX_SESSIONS_PER_FAMILY) {
      throw new PolicyDeniedError("This approval has reached its session limit.");
    }
    family.sessionIds.add(sessionId);
  }

  unbind(familyId: string, sessionId: string): void {
    this.families.get(familyId)?.sessionIds.delete(sessionId);
  }

  inspect(
    token: string,
    resource: string
  ): {
    grantId: string;
    familyId: string;
    clientId: string;
    expiresAt: number;
    sessionExpiresAt: number;
  } {
    const grant = this.requireGrant(token, resource);
    const family = this.requireFamily(grant.familyId);
    return {
      grantId: grant.id,
      familyId: grant.familyId,
      clientId: grant.clientId,
      expiresAt: grant.expiresAt,
      sessionExpiresAt: family.expiresAt,
    };
  }

  authorize(token: string, resource: string, sessionId: string): SessionGrant {
    const grant = this.requireGrant(token, resource);
    if (!sessionId || !this.requireFamily(grant.familyId).sessionIds.has(sessionId)) {
      throw new PolicyDeniedError("The token is not authorized for this session.");
    }
    return grant.permissions;
  }

  recordUse(familyId: string): void {
    this.requireFamily(familyId).lastUsedAt = this.now();
  }

  lastUsedAt(familyId: string): number | undefined {
    return this.families.get(familyId)?.lastUsedAt;
  }

  revoke(grantId: string): void {
    for (const [digest, grant] of this.grants) {
      if (grant.id === grantId) {
        this.grants.delete(digest);
        this.notifyRevocation({ familyId: grant.familyId, grantIds: [grantId], reason: "revoked" });
        return;
      }
    }
  }

  revokeFamily(familyId: string): void {
    const grantIds: string[] = [];
    for (const [digest, grant] of this.grants) {
      if (grant.familyId === familyId) {
        grantIds.push(grant.id);
        this.grants.delete(digest);
      }
    }
    if (!this.families.delete(familyId)) return;
    this.notifyRevocation({ familyId, grantIds, reason: "family-revoked" });
  }

  onRevocation(listener: (event: GrantRevocation) => void): () => void {
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }

  list(): ReadonlyArray<{
    grantId: string;
    clientId: string;
    resource: string;
    permissions: SessionGrant;
    expiresAt: number;
    familyId: string;
    sessionIds: string[];
  }> {
    this.pruneExpired();
    return Array.from(this.grants.values(), (grant) => ({
      grantId: grant.id,
      clientId: grant.clientId,
      resource: grant.resource,
      permissions: grant.permissions,
      expiresAt: grant.expiresAt,
      familyId: grant.familyId,
      sessionIds: [...(this.families.get(grant.familyId)?.sessionIds ?? [])],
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
      this.expireGrant(grant);
      throw new PolicyDeniedError("Bearer token expired.");
    }
    if (grant.resource !== resource) throw new PolicyDeniedError("Bearer token audience mismatch.");
    return grant;
  }

  private pruneExpired(): void {
    for (const grant of this.grants.values()) {
      if (grant.expiresAt <= this.now()) this.expireGrant(grant);
    }
    for (const family of this.families.values()) {
      if (family.expiresAt <= this.now()) this.expireFamily(family.id);
    }
  }

  private requireFamily(familyId: string): GrantFamily {
    const family = this.families.get(familyId);
    if (!family || family.expiresAt <= this.now()) {
      if (family) this.expireFamily(familyId);
      throw new PolicyDeniedError("Bearer approval expired.");
    }
    return family;
  }

  private expireGrant(grant: GrantRecord): void {
    this.deleteGrant(grant.id);
    this.notifyRevocation({ familyId: grant.familyId, grantIds: [grant.id], reason: "expired" });
  }

  private expireFamily(familyId: string): void {
    const grantIds: string[] = [];
    for (const [digest, grant] of this.grants) {
      if (grant.familyId === familyId) {
        grantIds.push(grant.id);
        this.grants.delete(digest);
      }
    }
    if (!this.families.delete(familyId)) return;
    this.notifyRevocation({ familyId, grantIds, reason: "family-expired" });
  }

  private deleteGrant(grantId: string): void {
    for (const [digest, grant] of this.grants) {
      if (grant.id === grantId) this.grants.delete(digest);
    }
  }

  private notifyRevocation(event: GrantRevocation): void {
    for (const listener of this.revocationListeners) listener(event);
  }

  private digest(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
}

function samePermissions(first: SessionGrant, second: SessionGrant): boolean {
  const apps = new Set([...Object.keys(first), ...Object.keys(second)]);
  return [...apps].every(
    (app) => first[app as keyof SessionGrant] === second[app as keyof SessionGrant]
  );
}
