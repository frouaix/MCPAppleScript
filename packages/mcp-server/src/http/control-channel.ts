import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { AppNameSchema, PermissionSchema } from "../config/schema.js";
import type { ApprovalController } from "./approval-controller.js";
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
    })
    .strict(),
  z.object({ id, type: z.literal("revoke"), grantId: id }).strict(),
  z.object({ id, type: z.literal("revoke-exchange"), authorizationId: id }).strict(),
  z
    .object({ id, type: z.literal("confirm-write"), confirmationId: id, confirmed: z.boolean() })
    .strict(),
  z.object({ id, type: z.literal("revoke-all") }).strict(),
  z.object({ id, type: z.literal("probe"), app: probeAppSchema }).strict(),
]);
const MAX_LINE = 64 * 1024;

/**
 * Private inherited pipes for the local app, not an HTTP endpoint.
 * EOF ends the service; no credential is sent over this channel.
 */
export function attachControlChannel(
  controller: ApprovalController,
  input: Readable,
  output: Writable,
  stop: (error?: Error) => void
): void {
  let buffer = "";
  let ended = false;
  let probe: AbortController | undefined;
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    probe?.abort();
    stop(error);
  };
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    if (ended) return;
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      if (newline > MAX_LINE) {
        end(new Error("Control message exceeds the size limit."));
        return;
      }
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let raw: unknown;
      try {
        raw = JSON.parse(line) as unknown;
      } catch {
        output.write(JSON.stringify({ error: "Malformed control message." }) + "\n");
        continue;
      }
      const parsed = commandSchema.safeParse(raw);
      if (!parsed.success) {
        output.write(JSON.stringify({ error: "Invalid control message." }) + "\n");
        continue;
      }
      const command = parsed.data;
      if (command.type === "probe") {
        if (probe) {
          output.write(
            JSON.stringify({ id: command.id, ok: false, error: "A probe is already running." }) +
              "\n"
          );
          continue;
        }
        probe = new AbortController();
        void controller.probe(command.app, probe.signal).then(
          (message) => {
            probe = undefined;
            if (!ended) output.write(JSON.stringify({ id: command.id, ok: true, message }) + "\n");
          },
          (error: unknown) => {
            probe = undefined;
            if (!ended) {
              const message = error instanceof Error ? error.message : "Permission probe failed.";
              output.write(JSON.stringify({ id: command.id, ok: false, error: message }) + "\n");
            }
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
            controller.decide(command.approvalId, command.grant);
            break;
          case "revoke":
            controller.revoke(command.grantId);
            break;
          case "revoke-exchange":
            controller.revokePendingExchange(command.authorizationId);
            break;
          case "confirm-write":
            controller.confirmWrite(command.confirmationId, command.confirmed);
            break;
          case "revoke-all":
            controller.revokeAll();
            break;
        }
        output.write(JSON.stringify({ id: command.id, ok: true, result }) + "\n");
      } catch (error) {
        const message = error instanceof Error ? error.message : "Control operation failed.";
        output.write(JSON.stringify({ id: command.id, ok: false, error: message }) + "\n");
      }
    }
    if (buffer.length > MAX_LINE) end(new Error("Control message exceeds the size limit."));
  });
  input.on("end", () => end());
  input.on("error", (error) => end(error));
  output.on("error", (error) => end(error));
  output.write(JSON.stringify({ type: "ready" }) + "\n");
}
