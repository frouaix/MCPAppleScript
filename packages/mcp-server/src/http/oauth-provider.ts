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
  UnsupportedGrantTypeError,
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
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;

export interface ApprovalRequest {
  clientName: string;
  clientId: string;
  redirectUri: string;
  resource: string;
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
  private pending = 0;

  constructor(
    private readonly resource: URL,
    private readonly grants: SessionGrantStore,
    private readonly approve: (
      request: ApprovalRequest,
      signal: AbortSignal
    ) => Promise<SessionGrant | undefined>,
    private readonly now: () => number = Date.now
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
      throw new Error("OAuth resource must be the loopback MCP endpoint.");
    }
    this.clientsStore = {
      getClient: (id) => this.clients.get(id),
      registerClient: (client) => {
        if (this.clients.size >= MAX_CLIENTS) {
          throw new TemporarilyUnavailableError("Client registration limit reached.");
        }
        if (
          client.token_endpoint_auth_method !== "none" ||
          client.redirect_uris.length === 0 ||
          client.redirect_uris.length > 8 ||
          (client.client_name?.length ?? 0) > 256 ||
          !client.redirect_uris.every(isLoopbackRedirect)
        ) {
          throw new InvalidClientMetadataError(
            "Only public clients with loopback redirects are supported."
          );
        }
        const registered = {
          redirect_uris: [...client.redirect_uris],
          client_name: client.client_name,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
          scope: "mcp:tools",
          client_id: randomBytes(24).toString("base64url"),
          client_id_issued_at: Math.floor(this.now() / 1000),
        };
        this.clients.set(registered.client_id, registered);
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
      throw new InvalidRequestError("Invalid redirect URI.");
    }
    if (params.resource?.href !== this.resource.href)
      throw new InvalidTargetError("Invalid resource.");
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
    if (
      !record ||
      record.clientId !== client.client_id ||
      record.redirectUri !== redirectUri ||
      resource?.href !== this.resource.href ||
      !verifier ||
      !verifierPattern.test(verifier) ||
      !validChallenge(verifier, record.challenge)
    ) {
      throw new InvalidGrantError("Invalid authorization code or PKCE verifier.");
    }
    const { token } = this.grants.issue({
      clientId: client.client_id,
      resource: this.resource.href,
      permissions: record.permissions,
      expiresAt: this.now() + TOKEN_TTL_MS,
    });
    return {
      access_token: token,
      token_type: "Bearer",
      expires_in: TOKEN_TTL_MS / 1000,
      scope: "mcp:tools",
    };
  }

  async exchangeRefreshToken(): Promise<never> {
    throw new UnsupportedGrantTypeError("Session grants cannot be refreshed.");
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
