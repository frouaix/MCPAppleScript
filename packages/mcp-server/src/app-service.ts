#!/usr/bin/env node

import { mkdtemp, rmdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config/config.js";
import { ApprovalController } from "./http/approval-controller.js";
import { ApprovalQueue } from "./http/approval-queue.js";
import { createControlChannel } from "./http/control-channel.js";
import { startLocalService } from "./http/local-service.js";
import { Logger } from "./util/logging.js";
import { startGateway } from "./http/gateway.js";
import { startGatewayProcess } from "./http/gateway-process.js";

async function main(): Promise<void> {
  if (process.argv.includes("--http-gateway")) {
    const offset = process.argv.indexOf("--http-gateway");
    const path = process.argv[offset + 1];
    const port = Number(process.argv[offset + 2]);
    if (!path || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid HTTP gateway startup arguments.");
    }
    const gateway = await startGateway(path, port);
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      void gateway.close().catch((error: unknown) => {
        console.error("HTTP gateway shutdown failed:", error);
        process.exitCode = 1;
      });
    };
    process.stdin.on("end", close);
    process.stdin.on("error", close);
    process.stdin.resume();
    process.stdout.write("ready\n");
    return;
  }
  const config = loadConfig();
  const logger = new Logger(config.logging);
  const approvals = new ApprovalQueue();
  const directory = await mkdtemp(join(tmpdir(), "mcp-macos-apps-"));
  const socketPath = join(directory, "backend.sock");
  let service: Awaited<ReturnType<typeof startLocalService>> | undefined;
  let gateway: Awaited<ReturnType<typeof startGatewayProcess>> | undefined;
  let closing: Promise<void> | undefined;
  let starting = true;
  let stopRequested = false;
  const close = () => {
    closing ??= (async () => {
      await gateway?.close();
      await service?.close();
      await rmdir(directory);
    })();
    return closing;
  };
  const channel = createControlChannel(process.stdin, process.stdout, (error) => {
    if (error) {
      logger.error("Local app control channel failed", { error: error.message });
      process.exitCode = 1;
    }
    process.stdin.pause();
    stopRequested = true;
    if (starting) return;
    void close().catch((closeError: unknown) => {
      logger.error("Local service shutdown failed", { error: String(closeError) });
      process.exitCode = 1;
    });
  });
  try {
    gateway = await startGatewayProcess(socketPath, 39147, () => {
      logger.error("HTTP gateway stopped unexpectedly; closing the backend.");
      process.exitCode = 1;
      process.stdin.destroy();
      stopRequested = true;
      if (starting) return;
      void close().catch((error: unknown) => {
        logger.error("Local service shutdown failed", { error: String(error) });
      });
    });
    if (stopRequested) throw new Error("Local app disconnected during startup.");
    service = await startLocalService({
      config,
      logger,
      approvals,
      privateSocket: { path: socketPath, publicPort: 39147 },
      clientsFile: join(homedir(), "Library/Application Support/MCPmacosApps/oauth-clients.json"),
      approvalStorage: channel.storage,
      onApprovalStorageFailure: () =>
        channel.report(
          "Approval storage failed. Access has been stopped; revocation may not survive restart."
        ),
    });
    if (stopRequested) throw new Error("Local app disconnected during startup.");
  } catch (error) {
    channel.report(
      "Approval storage or local service startup failed. Check Keychain access and the service log."
    );
    try {
      await close();
    } finally {
      process.stdin.destroy();
    }
    throw error;
  }
  starting = false;
  const controller = new ApprovalController(service, approvals, config);
  channel.start(controller);
}

main().catch((error: unknown) => {
  console.error("Local app service failed:", error);
  process.exitCode = 1;
});
