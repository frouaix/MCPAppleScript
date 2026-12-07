import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { AppNameSchema, PermissionSchema } from "../config/schema.js";
import type { ApprovalController } from "./approval-controller.js";
import { approvalDurationSchema } from "./approval-queue.js";
import type { ApprovalDocument, ApprovalStorage } from "./approval-store.js";
import { probeAppSchema } from "./attribution-probe.js";

const id = z.string().min(1).max(128);
const commandSchema = z.discriminatedUnion("type", [
  z.object({ id, type: z.literal("snapshot") }).strict(),
  z
    .object({
      id,
      type: z.literal("decide"),
      approvalId: id,
      grant: z.record(AppNameSchema, PermissionSchema).optional(),
      durationHours: approvalDurationSchema.optional(),
    })
    .strict(),
  z.object({ id, type: z.literal("revoke"), grantId: id }).strict(),
  z.object({ id, type: z.literal("revoke-exchange"), authorizationId: id }).strict(),
  z
    .object({ id, type: z.literal("confirm-write"), confirmationId: id, confirmed: z.boolean() })
    .strict(),
  z.object({ id, type: z.literal("revoke-all") }).strict(),
  z.object({ id, type: z.literal("probe"), app: probeAppSchema }).strict(),
  z
    .object({
      id,
      type: z.literal("storage-result"),
      ok: z.boolean(),
      value: z.unknown().optional(),
      error: z.string().max(512).optional(),
    })
    .strict(),
]);
const MAX_LINE = 64 * 1024;
const STORAGE_TIMEOUT_MS = 15_000;

/** Private inherited pipes between the app and service, including Keychain operations. */
export function createControlChannel(
  input: Readable,
  output: Writable,
  stop: (error?: Error) => void
): {
  storage: ApprovalStorage;
  start(controller: ApprovalController): void;
  report(message: string): void;
} {
  let buffer = "";
  let ended = false;
  let controller: ApprovalController | undefined;
  let probe: AbortController | undefined;
  const pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    probe?.abort();
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Approval storage connection closed."));
    }
    pending.clear();
    stop(error);
  };
  const write = (value: unknown) => {
    if (ended) throw new Error("Approval storage connection closed.");
    const message = JSON.stringify(value);
    if (Buffer.byteLength(message) > MAX_LINE)
      throw new Error("Control message exceeds the size limit.");
    output.write(`${message}\n`);
  };
  const request = (operation: "load" | "save", value?: ApprovalDocument): Promise<unknown> => {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error("Approval storage timed out."));
      }, STORAGE_TIMEOUT_MS);
      timer.unref();
      pending.set(requestId, { resolve, reject, timer });
      try {
        write({ type: "approval-storage", id: requestId, operation, value });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(requestId);
        reject(error);
      }
    });
  };
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    if (ended) return;
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      if (Buffer.byteLength(buffer.slice(0, newline)) > MAX_LINE) {
        end(new Error("Control message exceeds the size limit."));
        return;
      }
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let raw: unknown;
      try {
        raw = JSON.parse(line) as unknown;
      } catch {
        write({ error: "Malformed control message." });
        continue;
      }
      const parsed = commandSchema.safeParse(raw);
      if (!parsed.success) {
        write({ error: "Invalid control message." });
        continue;
      }
      const command = parsed.data;
      if (command.type === "storage-result") {
        const request = pending.get(command.id);
        if (!request) continue;
        pending.delete(command.id);
        clearTimeout(request.timer);
        if (command.ok) request.resolve(command.value);
        else request.reject(new Error(command.error ?? "Keychain access failed."));
        continue;
      }
      if (!controller) {
        write({ id: command.id, ok: false, error: "Local service is starting." });
        continue;
      }
      if (command.type === "probe") {
        if (probe) {
          write({ id: command.id, ok: false, error: "A probe is already running." });
          continue;
        }
        probe = new AbortController();
        void controller.probe(command.app, probe.signal).then(
          (message) => {
            probe = undefined;
            if (!ended) write({ id: command.id, ok: true, message });
          },
          (error: unknown) => {
            probe = undefined;
            if (!ended)
              write({
                id: command.id,
                ok: false,
                error: error instanceof Error ? error.message : "Permission probe failed.",
              });
          }
        );
        continue;
      }
      try {
        let result: unknown;
        switch (command.type) {
          case "snapshot":
            result = controller.snapshot();
            break;
          case "decide":
            controller.decide(command.approvalId, command.grant, command.durationHours);
            break;
          case "revoke":
            result = controller.revoke(command.grantId);
            break;
          case "revoke-exchange":
            controller.revokePendingExchange(command.authorizationId);
            break;
          case "confirm-write":
            controller.confirmWrite(command.confirmationId, command.confirmed);
            break;
          case "revoke-all":
            result = controller.revokeAll();
            break;
        }
        if (result instanceof Promise) {
          void result.then(
            () => {
              if (!ended) write({ id: command.id, ok: true });
            },
            (error: unknown) => {
              if (!ended)
                write({
                  id: command.id,
                  ok: false,
                  error: error instanceof Error ? error.message : "Control operation failed.",
                });
            }
          );
        } else {
          write({ id: command.id, ok: true, result });
        }
      } catch (error) {
        write({
          id: command.id,
          ok: false,
          error: error instanceof Error ? error.message : "Control operation failed.",
        });
      }
    }
    if (Buffer.byteLength(buffer) > MAX_LINE)
      end(new Error("Control message exceeds the size limit."));
  });
  input.on("end", () => end());
  input.on("error", (error) => end(error));
  output.on("error", (error) => end(error));
  return {
    storage: {
      load: () => request("load"),
      save: async (value) => {
        await request("save", value);
      },
    },
    start(value) {
      controller = value;
      write({ type: "ready" });
    },
    report(message) {
      if (!ended) write({ type: "storage-error", error: message });
    },
  };
}

export function attachControlChannel(
  controller: ApprovalController,
  input: Readable,
  output: Writable,
  stop: (error?: Error) => void
): void {
  createControlChannel(input, output, stop).start(controller);
}
