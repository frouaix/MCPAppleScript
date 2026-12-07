import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppNameSchema, PermissionSchema } from "../config/schema.js";
import type { SessionGrant } from "../policy/policy.js";
import type { ApprovalRequest } from "./oauth-provider.js";

const permissionsSchema = z.record(AppNameSchema, PermissionSchema);
export const approvalDurationSchema = z.union([z.literal(24), z.literal(168), z.literal(720)]);
export type ApprovalDuration = z.infer<typeof approvalDurationSchema>;
export interface ApprovalDecision {
  permissions: SessionGrant;
  durationHours: ApprovalDuration;
}
const MAX_PENDING = 8;
const APPROVAL_TTL_MS = 2 * 60_000;

export interface PendingApproval extends ApprovalRequest {
  id: string;
  expiresAt: number;
}

interface PendingEntry {
  request: PendingApproval;
  finish: (grant: ApprovalDecision | undefined) => void;
  timer: ReturnType<typeof setTimeout>;
  detachAbort: () => void;
}

/** In-process queue for a trusted local user interface; never expose resolve to MCP clients. */
export class ApprovalQueue {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<() => void>();
  private closed = false;

  request(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision | undefined> {
    if (this.closed || signal?.aborted || this.pending.size >= MAX_PENDING) {
      return Promise.resolve(undefined);
    }
    const id = randomUUID();
    const pending: PendingApproval = {
      ...request,
      id,
      clientName: request.clientName.replace(/\p{C}/gu, "").slice(0, 100),
      expiresAt: Date.now() + APPROVAL_TTL_MS,
    };
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish(id, undefined), APPROVAL_TTL_MS);
      timer.unref();
      const abort = () => this.finish(id, undefined);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        request: pending,
        finish: resolve,
        timer,
        detachAbort: () => signal?.removeEventListener("abort", abort),
      });
      this.notify();
    });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): PendingApproval[] {
    return Array.from(this.pending.values(), ({ request }) => ({ ...request }));
  }

  decide(id: string, value: SessionGrant | undefined, durationHours?: ApprovalDuration): void {
    const entry = this.pending.get(id);
    if (!entry || entry.request.expiresAt <= Date.now()) {
      this.finish(id, undefined);
      throw new Error("Approval request not found or expired.");
    }
    const grant =
      value === undefined
        ? undefined
        : {
            permissions: Object.freeze(permissionsSchema.parse(value)),
            durationHours: approvalDurationSchema.parse(durationHours),
          };
    this.finish(id, grant);
  }

  close(): void {
    this.closed = true;
    for (const id of this.pending.keys()) this.finish(id, undefined);
  }

  private finish(id: string, grant: ApprovalDecision | undefined): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.detachAbort();
    entry.finish(grant);
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
