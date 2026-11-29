import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mcpBridgeExecutable } from "../exec/mcp-bridge.js";

export const probeAppSchema = z.enum([
  "calendar",
  "reminders",
  "contacts",
  "photos",
  "notes",
  "messages",
]);
export type ProbeApp = z.infer<typeof probeAppSchema>;

/** Trigger a user-initiated permission request without reading personal content. */
export async function runAttributionProbe(app: ProbeApp, signal: AbortSignal): Promise<string> {
  if (app === "notes" || app === "messages") {
    const bundle = app === "notes" ? "com.apple.Notes" : "com.apple.MobileSMS";
    const object = app === "notes" ? "folder" : "chat";
    const id = `mcp-permission-probe-${randomUUID()}`;
    const script = `tell application id "${bundle}" to get id of ${object} id "${id}"`;
    return new Promise((resolve, reject) => {
      execFile(
        "/usr/bin/osascript",
        ["-e", script],
        { timeout: 120_000, maxBuffer: 1024 * 1024, signal },
        (error, _stdout, stderr) => {
          if (!error) {
            reject(new Error("Unexpected success for a nonexistent object."));
          } else if (stderr.includes("-1728")) {
            resolve(
              "Expected object-not-found error (-1728). Check Automation settings for the sender."
            );
          } else {
            reject(new Error(stderr.trim() || `Automation probe failed: ${error.message}`));
          }
        }
      );
    });
  }
  const operation = `probe.${app}`;
  return new Promise((resolve, reject) => {
    const child = execFile(
      mcpBridgeExecutable(),
      [],
      { timeout: 120_000, maxBuffer: 1024 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || `Permission probe failed: ${error.message}`));
          return;
        }
        try {
          const result = z
            .object({
              operation: z.literal(operation),
              access: z.enum(["granted", "denied", "limited"]),
            })
            .parse(JSON.parse(stdout) as unknown);
          resolve(`Permission status: ${result.access}. Check Privacy settings for the sender.`);
        } catch {
          reject(new Error("Permission probe returned an invalid response."));
        }
      }
    );
    child.stdin?.on("error", (error) => reject(error));
    child.stdin?.end(JSON.stringify({ operation }));
  });
}
