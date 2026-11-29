import { spawn } from "node:child_process";
import { isSea } from "node:sea";

export async function startGatewayProcess(socketPath: string, port: number, onExit: () => void) {
  const entry = process.argv[1];
  const entryArgs = isSea() ? [] : entry ? [...process.execArgv, entry] : undefined;
  if (!entryArgs) throw new Error("Missing app service entry point.");
  const args = [...entryArgs, "--http-gateway", socketPath, String(port)];
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"] });
  let stopping = false;
  let ready = false;
  child.once("exit", () => {
    if (ready && !stopping) onExit();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let buffer = "";
      const cleanup = () => {
        clearTimeout(timer);
        child.off("error", fail);
        child.off("exit", exited);
        child.stdout.off("data", received);
      };
      const fail = (error: Error) => {
        cleanup();
        reject(error);
      };
      const exited = () => fail(new Error("HTTP gateway exited before becoming ready."));
      const received = (data: Buffer) => {
        buffer += data.toString();
        if (!"ready\n".startsWith(buffer)) {
          fail(new Error("Invalid HTTP gateway startup response."));
        } else if (buffer === "ready\n") {
          cleanup();
          ready = true;
          resolve();
        }
      };
      const timer = setTimeout(() => fail(new Error("HTTP gateway startup timed out.")), 10_000);
      child.once("error", fail);
      child.once("exit", exited);
      child.stdout.on("data", received);
    });
  } catch (error) {
    stopping = true;
    child.kill();
    throw error;
  }
  child.stdout.resume();
  return {
    async close(): Promise<void> {
      stopping = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill(), 5_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.stdin.end();
      });
    },
  };
}
