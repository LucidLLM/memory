import { createLogger, defineConfig } from "vite";

const configured = process.env.DEMO_BFF_URL ?? "http://127.0.0.1:3001";
let target;
try {
  const url = new URL(configured);
  if (url.origin === configured && ["http:", "https:"].includes(url.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) target = url.origin;
} catch {}
if (!target) throw new Error("Set DEMO_BFF_URL to an exact loopback host origin.");

const logger = createLogger();
const logError = logger.error.bind(logger);
logger.error = (message, options) => {
  // The Vite 6 proxy includes the raw scoped request URL and stack in both error paths.
  if (/(?:http|ws) proxy error:/.test(message)) {
    logError("The local demo host is unavailable.", { timestamp: true });
  } else {
    logError(message, options);
  }
};

const proxy = { "/api": { target, changeOrigin: false } };
export default defineConfig({
  customLogger: logger,
  server: { proxy, strictPort: true },
  preview: { proxy, strictPort: true },
  build: { outDir: "web-dist", emptyOutDir: true },
});
