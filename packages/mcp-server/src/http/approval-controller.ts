import { AppNameSchema, type Config, type Permission } from "../config/schema.js";
import type { SessionGrant } from "../policy/policy.js";
import type { ApprovalDuration, ApprovalQueue } from "./approval-queue.js";
import { runAttributionProbe, type ProbeApp } from "./attribution-probe.js";
import type { startLocalService } from "./local-service.js";

type LocalService = Awaited<ReturnType<typeof startLocalService>>;
const level: Record<Permission, number> = { off: 0, read: 1, readwrite: 2 };

/** Intended only for a trusted local user interface, not an HTTP or MCP endpoint. */
export class ApprovalController {
  constructor(
    private readonly service: LocalService,
    private readonly approvals: ApprovalQueue,
    private readonly config: Config
  ) {}

  snapshot() {
    const ceiling = Object.fromEntries(
      AppNameSchema.options.map((app) => [
        app,
        this.config.permissions.apps[app] ?? this.config.permissions.default,
      ])
    );
    return {
      resource: this.service.resource.href,
      ceiling,
      pending: this.approvals.list(),
      confirmations: this.service.confirmations.list(),
      awaitingExchange: this.service
        .listPendingExchanges()
        .map((grant) => ({ ...grant, clientName: this.service.clientName(grant.clientId) })),
      grants: this.service.listApprovals().map((approval) => ({
        grantId: approval.id,
        clientId: approval.clientId,
        resource: this.service.resource.href,
        permissions: approval.permissions,
        expiresAt: approval.expiresAt,
        lastUsedAt: this.service.grants.lastUsedAt(approval.id),
        clientName: this.service.clientName(approval.clientId),
      })),
    };
  }

  decide(id: string, grant: SessionGrant | undefined, durationHours?: ApprovalDuration): void {
    if (grant) {
      for (const app of AppNameSchema.options) {
        const permission = grant[app];
        const ceiling = this.config.permissions.apps[app] ?? this.config.permissions.default;
        if (permission && level[permission] > level[ceiling]) {
          throw new Error(`Requested ${app} access exceeds the configured ceiling.`);
        }
      }
    }
    this.approvals.decide(id, grant, durationHours);
  }

  async revoke(approvalId: string): Promise<void> {
    try {
      if (!(await this.service.revokeApproval(approvalId))) {
        throw new Error("Session approval not found or expired.");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "Session approval not found or expired.")
        throw error;
      throw new Error(
        "Approval was revoked locally, but durable revocation failed and it may return after restart."
      );
    }
  }

  revokePendingExchange(id: string): void {
    this.service.revokePendingExchange(id);
  }

  confirmWrite(id: string, confirmed: boolean): void {
    this.service.confirmations.decide(id, confirmed);
  }

  probe(app: ProbeApp, signal: AbortSignal): Promise<string> {
    return runAttributionProbe(app, signal);
  }

  async revokeAll(): Promise<void> {
    for (const grant of this.service.listPendingExchanges()) {
      this.service.revokePendingExchange(grant.id);
    }
    for (const pending of this.approvals.list()) this.approvals.decide(pending.id, undefined);
    try {
      await this.service.revokeAllApprovals();
    } catch {
      throw new Error(
        "Approvals were revoked locally, but durable revocation failed and they may return after restart."
      );
    }
    for (const grant of this.service.grants.list()) this.service.grants.revoke(grant.grantId);
  }
}
