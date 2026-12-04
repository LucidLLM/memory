type Settings = {
  connectionString: string;
  workspace: string;
  apiKey: string;
  cursorSecret: string;
  port: number;
  host: string;
};

export function databaseUrl(environment: NodeJS.ProcessEnv): string {
  const value = environment.MEMORY_DATABASE_URL;
  try {
    if (value) {
      const parsed = new URL(value);
      if (["postgres:", "postgresql:"].includes(parsed.protocol) && parsed.hostname && parsed.pathname.length > 1) return value;
    }
  } catch {
    // Return the same bounded error for malformed settings.
  }
  throw new Error("Set MEMORY_DATABASE_URL to a PostgreSQL connection URL.");
}

export function readSettings(environment: NodeJS.ProcessEnv): Settings {
  const connectionString = databaseUrl(environment);
  const apiKey = environment.MEMORY_API_KEY;
  const cursorSecret = environment.MEMORY_CURSOR_SECRET;
  const workspace = environment.MEMORY_WORKSPACE_ID;
  const port = environment.MEMORY_PORT ?? "8787";
  const host = environment.MEMORY_HOST ?? "127.0.0.1";
  if (!apiKey || !/^[A-Za-z0-9._~-]{32,512}$/.test(apiKey)) throw new Error("Set MEMORY_API_KEY to a high-entropy bearer value.");
  if (!cursorSecret || !/^[A-Za-z0-9._~-]{32,512}$/.test(cursorSecret) || apiKey === cursorSecret) {
    throw new Error("Set MEMORY_CURSOR_SECRET to a separate high-entropy value.");
  }
  if (!workspace || !/^[A-Za-z0-9._~-]{1,128}$/.test(workspace)) throw new Error("Set a stable MEMORY_WORKSPACE_ID.");
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("Set MEMORY_PORT from 1 to 65535.");
  if (!/^[A-Za-z0-9.:-]{1,253}$/.test(host)) throw new Error("Set MEMORY_HOST to a valid bind address.");
  return { connectionString, apiKey, cursorSecret, workspace, host, port: Number(port) };
}
