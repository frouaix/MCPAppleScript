import { createServer, request } from "node:http";

const MAX_REQUESTS = 128;

/** Forwards credentials but cannot issue grants, approve writes, or execute macOS operations. */
export async function startGateway(socketPath: string, port = 0) {
  let host = "";
  let active = 0;
  const listener = createServer((req, res) => {
    if (
      req.socket.remoteAddress !== "127.0.0.1" ||
      req.headers.host !== host ||
      req.headers.origin !== undefined
    ) {
      res.writeHead(403).end();
      return;
    }
    if (active >= MAX_REQUESTS) {
      res.writeHead(503).end();
      return;
    }
    active++;
    const upstream = request({
      socketPath,
      path: req.url,
      method: req.method,
      headers: req.headers,
    });
    let finished = false;
    const release = () => {
      if (finished) return;
      finished = true;
      active--;
    };
    upstream.on("response", (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.on("error", () => res.destroy());
      response.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.on("error", () => upstream.destroy());
    res.on("close", () => {
      upstream.destroy();
      release();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(port, "127.0.0.1", () => {
      listener.off("error", reject);
      resolve();
    });
  });
  const address = listener.address();
  if (!address || typeof address === "string") {
    listener.close();
    throw new Error("HTTP gateway did not obtain a TCP address.");
  }
  host = `127.0.0.1:${address.port}`;
  return {
    port: address.port,
    async close(): Promise<void> {
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}
