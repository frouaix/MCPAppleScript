import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";
import { ConfigSchema } from "../../src/config/schema.js";
import { ApprovalQueue } from "../../src/http/approval-queue.js";
import { startLocalService } from "../../src/http/local-service.js";
import { Logger } from "../../src/util/logging.js";

const inspector = process.env.APPLESCRIPT_INSPECTOR_BINARY;
const mcpdo = process.env.APPLESCRIPT_MCPDO_BINARY;
const exec = promisify(execFile);
const terminal = `
import os, pty, signal, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
def stop(signum, frame):
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
while True:
    try:
        data = os.read(fd, 65536)
    except OSError:
        break
    if not data:
        break
    os.write(1, data)
_, status = os.waitpid(pid, 0)
os.close(fd)
sys.exit(os.waitstatus_to_exitcode(status))
`;

for (const client of [
  { name: "Inspector CLI", binary: inspector, daemon: false },
  { name: "mcpdo", binary: mcpdo, daemon: true },
]) {
  it(
    client.daemon
      ? "documents mcpdo rejection when its helper and daemon reuse one token for two sessions"
      : "unmodified Inspector CLI completes OAuth discovery, PKCE, local approval, and tool discovery",
    { skip: !client.binary, timeout: 30_000 },
    async (context) => {
      const binary = client.binary;
      assert.ok(binary);
      const directory = await mkdtemp(join(tmpdir(), "mi-"));
      const clientConfig = join(directory, "client.json");
      await writeFile(clientConfig, "{}");
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const address = listener.address();
      assert.ok(address && typeof address === "object");
      const callback = new URL(`http://127.0.0.1:${address.port}/oauth/callback`);
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
      const approvals = new ApprovalQueue();
      const service = await startLocalService({
        config: ConfigSchema.parse({ permissions: { default: "off" } }),
        logger: new Logger({ level: "error", redact: [] }),
        approvals,
      });
      let decisions = 0;
      let revocations = 0;
      let bindingAttempts = 0;
      const bind = service.grants.bind.bind(service.grants);
      service.grants.bind = (...args) => {
        bindingAttempts++;
        bind(...args);
      };
      const unsubscribeRevocations = service.grants.onRevocation(() => {
        revocations++;
      });
      const unsubscribe = approvals.onChange(() => {
        const [pending] = approvals.list();
        if (pending) {
          decisions++;
          // Synthetic approval grants no macOS app access.
          approvals.decide(pending.id, {});
        }
      });
      const env: Record<string, string | undefined> = {
        ...process.env,
        MCP_STORAGE_DIR: directory,
        MCP_INSPECTOR_DAEMON_DIR: directory,
        MCP_INSPECTOR_SECRET_STORE: client.daemon ? "file" : "memory",
        MCP_INSPECTOR_SECRET_FILE: join(directory, "secrets.json"),
        MCP_INSPECTOR_SECRET_KEY: randomBytes(32).toString("hex"),
        MCP_INSPECTOR_DAEMON_TOKEN: randomBytes(32).toString("hex"),
        MCP_CATALOG_PATH: join(directory, "catalog.json"),
        MCP_AUTO_OPEN_ENABLED: "false",
        MCP_CLIENT_CONFIG_PATH: clientConfig,
        MCP_OAUTH_CALLBACK_URL: callback.href,
        NO_COLOR: "1",
      };
      delete env.MCP_INSPECTOR_SECRET_KEY_FILE;
      const args = client.daemon
        ? [
            "--format",
            "json",
            "--connection",
            "interop",
            "connect",
            "--transport",
            "http",
            "--server-url",
            service.resource.href,
          ]
        : [
            "--cli",
            "--transport",
            "http",
            "--server-url",
            service.resource.href,
            "--method",
            "tools/list",
            "--format",
            "json",
            "--quiet",
            "--client-config",
            clientConfig,
            "--callback-url",
            callback.href,
          ];
      const child = spawn("python3", ["-c", terminal, process.execPath, binary, ...args], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stopped = new Promise<number | null>((resolve, reject) => {
        child.once("exit", resolve);
        child.once("error", reject);
      });
      void stopped.catch(() => {});
      context.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await stopped;
        unsubscribe();
        unsubscribeRevocations();
        if (client.daemon) {
          await exec(process.execPath, [binary, "daemon", "stop"], { env, timeout: 10_000 });
        }
        await service.close();
        for (const file of await readdir(directory)) {
          await unlink(join(directory, file));
        }
        await rmdir(directory);
      });
      let stdout = "";
      let stderr = "";
      let navigation: Promise<void> | undefined;
      const deadline = setTimeout(() => child.kill(), 10_000);
      context.after(() => clearTimeout(deadline));
      const navigate = () => {
        const url = (stdout + stderr).match(/Please navigate to: (http:\/\/[^\s]+)/)?.[1];
        if (url && !navigation) {
          navigation = (async () => {
            const authorization = new URL(url);
            assert.equal(authorization.origin, service.resource.origin);
            assert.equal(authorization.pathname, "/authorize");
            const response = await fetch(authorization, { redirect: "manual" });
            assert.equal(response.status, 302);
            const destination = new URL(response.headers.get("location") ?? "");
            assert.equal(destination.origin, callback.origin);
            assert.equal(destination.pathname, callback.pathname);
            assert.ok(destination.searchParams.get("code"));
            assert.equal((await fetch(destination)).status, 200);
          })();
          void navigation.catch(() => child.kill());
        }
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        navigate();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        navigate();
      });
      const code = await stopped;
      await navigation;
      assert.equal(decisions, 1);
      if (client.daemon) {
        assert.equal(code, 3);
        assert.match(stdout + stderr, /Authorization complete/);
        assert.match(stdout + stderr, /"code":"auth_required"/);
        assert.match(stdout + stderr, /"message":"Unauthorized"/);
        assert.equal(bindingAttempts, 2);
        assert.equal(revocations, 0);
        const grants = service.grants.list();
        assert.equal(grants.length, 1);
        assert.ok(grants[0]?.sessionId);
        assert.equal(approvals.list().length, 0);
        return;
      }
      assert.equal(
        code,
        0,
        `Inspector failed without completing OAuth (exit ${code}): ${(stdout + stderr).replace(
          /https?:\/\/[^\s"]+/g,
          "[URL]"
        )}`
      );
      const payload = stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("{"))
        .at(-1);
      assert.ok(payload);
      const result = JSON.parse(payload) as { result: { tools: { name: string }[] } };
      assert.ok(result.result.tools.some((tool) => tool.name === "applescript.ping"));
      assert.ok(!result.result.tools.some((tool) => tool.name.startsWith("notes.")));
      assert.equal(approvals.list().length, 0);
    }
  );
}
