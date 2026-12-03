import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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

const CODE_TTL_MS = 2 * 60_000;
const TOKEN_TTL_MS = 60 * 60_000;
const MAX_CLIENTS = 64;
const MAX_PENDING = 8;
// An approval lasts this long; each access token it yields still expires after TOKEN_TTL_MS.
const APPROVAL_TTL_MS = 24 * 60 * 60_000;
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
  private pending = 0;
  private readonly diagnose: (event: string, data: Record<string, unknown>) => void;

  constructor(
    private readonly resource: URL,
    private readonly grants: SessionGrantStore,
    private readonly approve: (
      request: ApprovalRequest,
      signal: AbortSignal
    ) => Promise<SessionGrant | undefined>,
    private readonly now: () => number = Date.now,
    options: {
      // Receives rejection reasons that are kept out of client-visible errors.
      diagnose?: (event: string, data: Record<string, unknown>) => void;
      // Registrations survive restarts because clients cache their client_id.
      savedClients?: unknown;
      saveClients?: (clients: OAuthClientInformationFull[]) => void;
    } = {}
  ) {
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
          const oldest = this.clients.keys().next().value;
          if (oldest !== undefined) this.clients.delete(oldest);
        }
        this.clients.set(registered.client_id, registered);
        saveClients([...this.clients.values()]);
        return registered;
      },
    };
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
    let permissions: SessionGrant | undefined;
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", onClose);
    try {
      permissions = await this.approve(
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
    }
    if (!permissions || controller.signal.aborted) {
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
      permissions: Object.freeze({ ...permissions }),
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
    this.pruneApprovals();
    if (this.approvals.size >= MAX_APPROVALS) {
      const oldest = this.approvals.keys().next().value;
      if (oldest !== undefined) this.removeApproval(oldest);
    }
    const refreshToken = randomBytes(32).toString("base64url");
    const approval: Approval = {
      id: randomBytes(16).toString("base64url"),
      clientId: client.client_id,
      permissions: record.permissions,
      expiresAt: this.now() + APPROVAL_TTL_MS,
      grantIds: [],
    };
    this.approvals.set(hash(refreshToken), approval);
    return { ...this.issueGrant(approval), refresh_token: refreshToken };
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ) {
    this.pruneApprovals();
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
  }

  /** User-approved sessions; each may yield several short-lived access grants. */
  listApprovals(): ReadonlyArray<{
    id: string;
    clientId: string;
    permissions: SessionGrant;
    expiresAt: number;
  }> {
    this.pruneApprovals();
    return Array.from(this.approvals.values(), ({ id, clientId, permissions, expiresAt }) => ({
      id,
      clientId,
      permissions,
      expiresAt,
    }));
  }

  /** Revokes an approval, its refresh token, and every access grant it issued. */
  revokeApproval(id: string): boolean {
    for (const [digest, approval] of this.approvals) {
      if (approval.id === id) {
        this.removeApproval(digest);
        return true;
      }
    }
    return false;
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
    if (codePattern.test(request.token)) {
      const digest = hash(request.token);
      if (this.approvals.get(digest)?.clientId === client.client_id) {
        this.removeApproval(digest);
        return;
      }
    }
    this.grants.revokeToken(request.token, this.resource.href, client.client_id);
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

  private pruneApprovals(): void {
    for (const [digest, approval] of this.approvals) {
      if (approval.expiresAt <= this.now()) this.removeApproval(digest);
    }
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
