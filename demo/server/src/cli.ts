import { once } from "node:events";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { createDemoApp } from "./app.js";
import { demoConfig } from "./config.js";

export async function main(env: NodeJS.ProcessEnv) {
  const settings = demoConfig(env);
  const log = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");
  const server = createServer({ requestTimeout: 8_000, headersTimeout: 5_000, keepAliveTimeout: 2_000 },
    createDemoApp({ ...settings, log }));
  server.listen(settings.port, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch {
    throw new Error("Demo host could not bind the configured port.");
  }
  log({ event: "demo_host_listening", port: settings.port });
  const stop = () => {
    server.close(() => log({ event: "demo_host_stopped" }));
    const deadline = setTimeout(() => server.closeAllConnections(), 5_000);
    deadline.unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.env).catch((error: unknown) => {
    const message = error instanceof Error && /^(?:Set |Check |Demo host could not bind)/.test(error.message)
      ? error.message : "Demo host could not start.";
    process.stderr.write(message + "\n");
    process.exitCode = 1;
  });
}
