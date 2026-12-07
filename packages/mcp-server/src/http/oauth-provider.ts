import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  AccessDeniedError,
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { SessionGrantStore } from "../policy/session-grants.js";
import type { SessionGrant } from "../policy/policy.js";
import { PolicyDeniedError } from "../util/errors.js";
import {
  parseApprovalDocument,
  type ApprovalDocument,
  type ApprovalStorage,
} from "./approval-store.js";
import {
  approvalDurationSchema,
  type ApprovalDecision,
  type ApprovalDuration,
} from "./approval-queue.js";

const CODE_TTL_MS = 2 * 60_000;
const TOKEN_TTL_MS = 60 * 60_000;
const MAX_CLIENTS = 64;
const MAX_PENDING = 8;
const MAX_APPROVALS = 16;
const MAX_GRANTS_PER_APPROVAL = 8;
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

export interface ApprovalRequest {
  clientName: string;
  clientId: string;
  redirectUri: string;
  resource: string;
}

interface Approval {
  id: string;
  clientId: string;
  permissions: SessionGrant;
  expiresAt: number;
  grantIds: string[];
}

interface AuthorizationCode {
  id: string;
  clientId: string;
  redirectUri: string;
  challenge: string;
  permissions: SessionGrant;
  durationHours: ApprovalDuration;
  expiresAt: number;
}

/**
 * The approval callback must be backed by an independent user-operated interface.
 * Client names are unverified and must be displayed as such.
 */
export class LocalOAuthProvider implements OAuthServerProvider {
  readonly skipLocalPkceValidation = true;
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly codes = new Map<string, AuthorizationCode>();
  // Keyed by refresh token digest. Refresh tokens are not rotated because a client may
  // share one cached refresh token between concurrently starting processes.
  private readonly approvals = new Map<string, Approval>();
  private readonly busyClients = new Map<string, number>();
  private operation: Promise<void> = Promise.resolve();
  private storageFailed = false;
  private pending = 0;
  private readonly diagnose: (event: string, data: Record<string, unknown>) => void;
  private readonly storage?: ApprovalStorage;
  private readonly ensureClientsSaved?: () => Promise<void>;
  private readonly onStorageFailure?: () => void;

  constructor(
    private readonly resource: URL,
    private readonly grants: SessionGrantStore,
    private readonly approve: (
      request: ApprovalRequest,
      signal: AbortSignal
    ) => Promise<ApprovalDecision | undefined>,
    private readonly now: () => number = Date.now,
    options: {
      // Receives rejection reasons that are kept out of client-visible errors.
      diagnose?: (event: string, data: Record<string, unknown>) => void;
      // Registrations survive restarts because clients cache their client_id.
      savedClients?: unknown;
      saveClients?: (clients: OAuthClientInformationFull[]) => void;
      storage?: ApprovalStorage;
      ensureClientsSaved?: () => Promise<void>;
      onStorageFailure?: () => void;
    } = {}
  ) {
    this.storage = options.storage;
    this.ensureClientsSaved = options.ensureClientsSaved;
    this.onStorageFailure = options.onStorageFailure;
    this.diagnose = options.diagnose ?? (() => {});
    const saveClients = options.saveClients ?? (() => {});
    if (
      resource.protocol !== "http:" ||
      resource.hostname !== "127.0.0.1" ||
      resource.pathname !== "/mcp" ||
      resource.search ||
      resource.hash ||
      resource.username ||
      resource.password
    ) {
      throw new Error("OAuth resource must be the loopback MCP endpoint.");
    }

    for (const saved of Array.isArray(options.savedClients) ? options.savedClients : []) {
      const client = restoreClient(saved);
      if (client && this.clients.size < MAX_CLIENTS) this.clients.set(client.client_id, client);
    }
    this.clientsStore = {
      getClient: (id) => this.clients.get(id),
      registerClient: (client) => {
        if (!validClientMetadata(client)) {
          this.diagnose("OAuth registration rejected", {
            authMethod: client.token_endpoint_auth_method ?? null,
            redirectUris: client.redirect_uris.map(String),
          });
          throw new InvalidClientMetadataError(
            "Only public clients with loopback redirects are supported."
          );
        }
        const registered = {
          redirect_uris: [...client.redirect_uris],
          client_name: client.client_name,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          scope: "mcp:tools",
          client_id: randomBytes(24).toString("base64url"),
          client_id_issued_at: Math.floor(this.now() / 1000),
        };
        if (this.clients.size >= MAX_CLIENTS) {
          const used = new Set([...this.approvals.values()].map((approval) => approval.clientId));
          for (const code of this.codes.values()) used.add(code.clientId);
          for (const id of this.busyClients.keys()) used.add(id);
          const oldest = [...this.clients.keys()].find((id) => !used.has(id));
          if (oldest === undefined)
            throw new TemporarilyUnavailableError("Client registration limit reached.");
          this.clients.delete(oldest);
        }
        this.clients.set(registered.client_id, registered);
        saveClients([...this.clients.values()]);
        return registered;
      },
    };
  }

  async restoreApprovals(): Promise<void> {
    if (!this.storage) return;
    const document = parseApprovalDocument(await this.storage.load());
    for (const saved of document.approvals) {
      if (saved.resource !== this.resource.href || !this.clients.has(saved.clientId)) {
        throw new Error("Stored approval has an unknown client or resource.");
      }
      if (saved.expiresAt <= this.now()) continue;
      if (saved.expiresAt > this.now() + 720 * 60 * 60_000) {
        throw new Error("Stored approval exceeds the maximum lifetime.");
      }
      this.approvals.set(saved.digest, {
        id: saved.id,
        clientId: saved.clientId,
        permissions: Object.freeze(saved.permissions),
        expiresAt: saved.expiresAt,
        grantIds: [],
      });
    }
    if (document.approvals.length !== this.approvals.size) await this.persistApprovals();
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Parameters<OAuthServerProvider["authorize"]>[2]
  ): Promise<void> {
    if (
      !client.redirect_uris.includes(params.redirectUri) ||
      !isLoopbackRedirect(params.redirectUri)
    ) {
      this.diagnose("OAuth authorization rejected", { reason: "redirect_uri" });
      throw new InvalidRequestError("Invalid redirect URI.");
    }
    if (params.resource?.href !== this.resource.href) {
      this.diagnose("OAuth authorization rejected", {
        reason: "resource",
        resource: params.resource?.href ?? null,
      });
      throw new InvalidTargetError("Invalid resource.");
    }
    if (!codePattern.test(params.codeChallenge))
      throw new InvalidRequestError("Invalid PKCE challenge.");
    if (params.scopes?.some((scope) => scope !== "mcp:tools")) {
      throw new InvalidScopeError("Unsupported scope.");
    }
    this.pruneCodes();
    if (this.pending + this.codes.size >= MAX_PENDING) {
      throw new TemporarilyUnavailableError("Authorization limit reached.");
    }
    this.pending++;
    this.holdClient(client.client_id);
    let decision: ApprovalDecision | undefined;
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", onClose);
    try {
      decision = await this.approve(
        {
          clientName: client.client_name ?? "Unknown client",
          clientId: client.client_id,
          redirectUri: new URL(params.redirectUri).href,
          resource: this.resource.href,
        },
        controller.signal
      );
    } finally {
      res.off("close", onClose);
      this.pending--;
      this.releaseClient(client.client_id);
    }
    if (!decision || controller.signal.aborted) {
      this.diagnose("OAuth authorization not approved", {
        reason: controller.signal.aborted ? "browser_disconnected" : "denied",
      });
      throw new AccessDeniedError("User did not approve this session.");
    }
    const code = randomBytes(32).toString("base64url");
    this.codes.set(hash(code), {
      id: randomBytes(16).toString("base64url"),
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      challenge: params.codeChallenge,
      permissions: Object.freeze({ ...decision.permissions }),
      durationHours: approvalDurationSchema.parse(decision.durationHours),
      expiresAt: this.now() + CODE_TTL_MS,
    });
    const redirect = new URL(params.redirectUri);
    redirect.searchParams.set("code", code);
    if (params.state !== undefined) redirect.searchParams.set("state", params.state);
    this.diagnose("OAuth authorization approved", {});
    res.redirect(redirect.href);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string
  ): Promise<string> {
    const record = this.findCode(code);
    if (!record || record.clientId !== client.client_id)
      throw new InvalidGrantError("Invalid code.");
    return record.challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    verifier?: string,
    redirectUri?: string,
    resource?: URL
  ) {
    const record = this.findCode(code);
    if (codePattern.test(code)) this.codes.delete(hash(code));
    const reason = !record
      ? "unknown_or_expired_code"
      : record.clientId !== client.client_id
        ? "client_id"
        : record.redirectUri !== redirectUri
          ? "redirect_uri"
          : resource?.href !== this.resource.href
            ? resource
              ? "resource_mismatch"
              : "resource_missing"
            : !verifier || !verifierPattern.test(verifier)
              ? "verifier_format"
              : !validChallenge(verifier, record.challenge)
                ? "pkce"
                : undefined;
    if (reason || !record) {
      this.diagnose("OAuth token exchange rejected", {
        reason: reason ?? "unknown_or_expired_code",
      });
      throw new InvalidGrantError("Invalid authorization code or PKCE verifier.");
    }
    this.holdClient(client.client_id);
    return this.exclusive(async () => {
      if (!this.clients.has(client.client_id)) {
        throw new InvalidGrantError("Client registration no longer exists.");
      }
      await this.checkStorage();
      await this.ensureClientsSaved?.();
      if (this.pruneApprovals()) await this.persistApprovals();
      const refreshToken = randomBytes(32).toString("base64url");
      const approval: Approval = {
        id: randomBytes(16).toString("base64url"),
        clientId: client.client_id,
        permissions: record.permissions,
        expiresAt: this.now() + record.durationHours * 60 * 60_000,
        grantIds: [],
      };
      const grant = this.issueGrant(approval);
      if (this.approvals.size >= MAX_APPROVALS) {
        const oldest = this.approvals.keys().next().value;
        if (oldest !== undefined) this.removeApproval(oldest);
      }
      this.approvals.set(hash(refreshToken), approval);
      await this.persistApprovals();
      return { ...grant, refresh_token: refreshToken };
    }).finally(() => this.releaseClient(client.client_id));
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ) {
    return this.exclusive(async () => {
      await this.checkStorage();
      if (this.pruneApprovals()) await this.persistApprovals();
      const approval = codePattern.test(refreshToken)
        ? this.approvals.get(hash(refreshToken))
        : undefined;
      const reason = !approval
        ? "unknown_or_expired_refresh_token"
        : approval.clientId !== client.client_id
          ? "client_id"
          : resource && resource.href !== this.resource.href
            ? "resource_mismatch"
            : undefined;
      if (reason || !approval) {
        this.diagnose("OAuth refresh rejected", { reason: reason ?? "unknown" });
        throw new InvalidGrantError("Invalid refresh token.");
      }
      if (scopes?.some((scope) => scope !== "mcp:tools")) {
        throw new InvalidScopeError("Unsupported scope.");
      }
      return { ...this.issueGrant(approval), refresh_token: refreshToken };
    });
  }

  /** User-approved sessions; each may yield several short-lived access grants. */
  listApprovals(): ReadonlyArray<{
    id: string;
    clientId: string;
    permissions: SessionGrant;
    expiresAt: number;
  }> {
    return Array.from(this.approvals.values())
      .filter((approval) => approval.expiresAt > this.now())
      .map(({ id, clientId, permissions, expiresAt }) => ({
        id,
        clientId,
        permissions,
        expiresAt,
      }));
  }

  /** Revokes an approval, its refresh token, and every access grant it issued. */
  async revokeApproval(id: string): Promise<boolean> {
    return this.exclusive(async () => {
      const entry = [...this.approvals].find(([, approval]) => approval.id === id);
      if (!entry) return false;
      try {
        await this.checkStorage();
      } catch (error) {
        this.removeApproval(entry[0]);
        throw error;
      }

      this.removeApproval(entry[0]);
      await this.persistApprovals();
      return true;
    });
  }

  async revokeAllApprovals(): Promise<void> {
    await this.exclusive(async () => {
      try {
        await this.checkStorage();
      } catch (error) {
        for (const digest of this.approvals.keys()) this.removeApproval(digest);
        throw error;
      }
      for (const digest of this.approvals.keys()) this.removeApproval(digest);
      await this.persistApprovals();
    });
  }

  async verifyAccessToken(token: string) {
    try {
      const grant = this.grants.inspect(token, this.resource.href);
      return {
        token,
        clientId: grant.clientId,
        expiresAt: Math.floor(grant.expiresAt / 1000),
        scopes: ["mcp:tools"],
        resource: this.resource,
      };
    } catch (error) {
      if (error instanceof PolicyDeniedError)
        throw new InvalidTokenError("Invalid or expired token.");
      throw error;
    }
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    await this.exclusive(async () => {
      if (codePattern.test(request.token)) {
        const digest = hash(request.token);
        if (this.approvals.get(digest)?.clientId === client.client_id) {
          try {
            await this.checkStorage();
          } catch (error) {
            this.removeApproval(digest);
            throw error;
          }
          this.removeApproval(digest);
          await this.persistApprovals();
          return;
        }
      }
      this.grants.revokeToken(request.token, this.resource.href, client.client_id);
    });
  }

  clientName(clientId: string): string {
    const name = this.clients.get(clientId)?.client_name ?? "Unknown client";
    return name.replace(/\p{C}/gu, "").slice(0, 100);
  }

  listPendingExchanges(): ReadonlyArray<{
    id: string;
    clientId: string;
    redirectUri: string;
    permissions: SessionGrant;
    expiresAt: number;
  }> {
    this.pruneCodes();
    return Array.from(
      this.codes.values(),
      ({ id, clientId, redirectUri, permissions, expiresAt }) => ({
        id,
        clientId,
        redirectUri,
        permissions,
        expiresAt,
      })
    );
  }

  revokePendingExchange(id: string): void {
    this.pruneCodes();
    for (const [digest, record] of this.codes) {
      if (record.id === id) {
        this.codes.delete(digest);
        return;
      }
    }
    throw new Error("Authorization not found or expired.");
  }

  private findCode(code: string): AuthorizationCode | undefined {
    if (!codePattern.test(code)) return undefined;
    const digest = hash(code);
    const record = this.codes.get(digest);
    if (record && record.expiresAt <= this.now()) {
      this.codes.delete(digest);
      return undefined;
    }
    return record;
  }

  private issueGrant(approval: Approval) {
    const live = new Set(this.grants.list().map((grant) => grant.grantId));
    approval.grantIds = approval.grantIds.filter((id) => live.has(id));
    while (approval.grantIds.length >= MAX_GRANTS_PER_APPROVAL) {
      const oldest = approval.grantIds.shift();
      if (oldest) this.grants.revoke(oldest);
    }
    const expiresAt = Math.min(this.now() + TOKEN_TTL_MS, approval.expiresAt);
    const { token, grantId } = this.grants.issue({
      clientId: approval.clientId,
      resource: this.resource.href,
      permissions: approval.permissions,
      expiresAt,
      familyId: approval.id,
      familyExpiresAt: approval.expiresAt,
    });
    approval.grantIds.push(grantId);
    return {
      access_token: token,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor((expiresAt - this.now()) / 1000)),
      scope: "mcp:tools",
    };
  }

  private removeApproval(digest: string): void {
    const approval = this.approvals.get(digest);
    this.approvals.delete(digest);
    if (approval) this.grants.revokeFamily(approval.id);
  }

  private pruneApprovals(): boolean {
    let changed = false;
    for (const [digest, approval] of this.approvals) {
      if (approval.expiresAt <= this.now()) {
        this.removeApproval(digest);
        changed = true;
      }
    }
    return changed;
  }

  private document(): ApprovalDocument {
    return {
      version: 1,
      approvals: Array.from(this.approvals, ([digest, approval]) => ({
        digest,
        id: approval.id,
        clientId: approval.clientId,
        resource: this.resource.href,
        permissions: approval.permissions,
        expiresAt: approval.expiresAt,
      })),
    };
  }

  private async checkStorage(): Promise<void> {
    if (this.storageFailed)
      throw new Error("Approval storage is unavailable; restart after recovery.");
    if (!this.storage) return;
    try {
      const stored = parseApprovalDocument(await this.storage.load());
      if (!isDeepStrictEqual(stored, this.document())) {
        throw new Error("Approval storage changed unexpectedly.");
      }
    } catch (error) {
      this.failStorage();
      throw error;
    }
  }

  private async persistApprovals(): Promise<void> {
    if (this.storageFailed)
      throw new Error("Approval storage is unavailable; restart after recovery.");
    if (!this.storage) return;
    try {
      await this.storage.save(this.document());
    } catch (error) {
      this.failStorage();
      throw error;
    }
  }

  private failStorage(): void {
    this.storageFailed = true;
    for (const approval of this.approvals.values()) this.grants.revokeFamily(approval.id);
    this.onStorageFailure?.();
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation);
    this.operation = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private holdClient(id: string): void {
    this.busyClients.set(id, (this.busyClients.get(id) ?? 0) + 1);
  }

  private releaseClient(id: string): void {
    const remaining = (this.busyClients.get(id) ?? 1) - 1;
    if (remaining === 0) this.busyClients.delete(id);
    else this.busyClients.set(id, remaining);
  }

  private pruneCodes(): void {
    for (const [digest, record] of this.codes) {
      if (record.expiresAt <= this.now()) this.codes.delete(digest);
    }
  }
}

function isLoopbackRedirect(value: string): boolean {
  if (value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      url.port !== "" &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validChallenge(verifier: string, challenge: string): boolean {
  const expected = Buffer.from(challenge, "ascii");
  const actual = Buffer.from(createHash("sha256").update(verifier).digest("base64url"), "ascii");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function validClientMetadata(client: {
  token_endpoint_auth_method?: string;
  redirect_uris: unknown[];
  client_name?: string;
}): boolean {
  return (
    client.token_endpoint_auth_method === "none" &&
    client.redirect_uris.length > 0 &&
    client.redirect_uris.length <= 8 &&
    (client.client_name?.length ?? 0) <= 256 &&
    client.redirect_uris.every((uri) => typeof uri === "string" && isLoopbackRedirect(uri))
  );
}

function restoreClient(value: unknown): OAuthClientInformationFull | undefined {
  if (!value || typeof value !== "object") return undefined;
  const saved = value as Record<string, unknown>;
  const { client_id: id, client_name: name, client_id_issued_at: issuedAt } = saved;
  const redirectUris = saved.redirect_uris;
  if (
    typeof id !== "string" ||
    !/^[A-Za-z0-9_-]{32}$/.test(id) ||
    !Array.isArray(redirectUris) ||
    (name !== undefined && typeof name !== "string") ||
    typeof issuedAt !== "number" ||
    !validClientMetadata({
      token_endpoint_auth_method: "none",
      redirect_uris: redirectUris,
      client_name: name,
    })
  ) {
    return undefined;
  }
  return {
    redirect_uris: redirectUris as string[],
    client_name: name,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: "mcp:tools",
    client_id: id,
    client_id_issued_at: issuedAt,
  };
}
