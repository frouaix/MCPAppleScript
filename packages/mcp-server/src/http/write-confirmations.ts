import { randomUUID } from "node:crypto";
import type { ConfirmationService } from "../mode/confirmation.js";

export interface WriteRequest {
  id: string;
  grantId: string;
  clientId: string;
  action: string;
  details: string;
  expiresAt: number;
}

interface Entry {
  request: WriteRequest;
  finish: (confirmed: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  detachAbort: () => void;
}

const MAX_PENDING = 8;
const MAX_DETAILS = 16 * 1024;
const TTL_MS = 2 * 60_000;

/** Decisions come only from the local user interface, never the MCP client. */
export class WriteConfirmations {
  private readonly pending = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private closed = false;

  forGrant(
    grantId: string,
    clientId: string,
    requestSignal: (id: string | number) => AbortSignal | undefined
  ): ConfirmationService {
    return {
      requestConfirmation: async (action, details, signal, requestId) => {
        const connection = requestId === undefined ? undefined : requestSignal(requestId);
        const signals = [signal, connection].filter((value): value is AbortSignal => !!value);
        const combined = signals.length ? AbortSignal.any(signals) : undefined;
        const result = await this.request(grantId, clientId, action, details, combined);
        const confirmed = result && !combined?.aborted;
        return {
          confirmed,
          message: confirmed
            ? "Confirmed."
            : "Local confirmation was not granted; operation not executed.",
        };
      },
    };
  }

  list(): WriteRequest[] {
    return Array.from(this.pending.values(), ({ request }) => ({ ...request }));
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  decide(id: string, confirmed: boolean): void {
    const entry = this.pending.get(id);
    if (!entry || entry.request.expiresAt <= Date.now()) {
      this.finish(id, false);
      throw new Error("Write confirmation not found or expired.");
    }
    this.finish(id, confirmed);
  }

  cancelGrant(grantId: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.request.grantId === grantId) this.finish(id, false);
    }
  }

  close(): void {
    this.closed = true;
    for (const id of this.pending.keys()) this.finish(id, false);
  }

  private request(
    grantId: string,
    clientId: string,
    action: string,
    details: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (
      this.closed ||
      signal?.aborted ||
      this.pending.size >= MAX_PENDING ||
      details.length > MAX_DETAILS
    ) {
      return Promise.resolve(false);
    }
    const id = randomUUID();
    const displayDetails = details.replace(/\p{C}/gu, (character) => {
      const codePoint = character.codePointAt(0);
      return `\\u{${codePoint?.toString(16)}}`;
    });
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish(id, false), TTL_MS);
      timer.unref();
      const abort = () => this.finish(id, false);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        request: {
          id,
          grantId,
          clientId,
          action,
          details: displayDetails,
          expiresAt: Date.now() + TTL_MS,
        },
        finish: resolve,
        timer,
        detachAbort: () => signal?.removeEventListener("abort", abort),
      });
      this.notify();
    });
  }

  private finish(id: string, confirmed: boolean): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.detachAbort();
    entry.finish(confirmed);
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
