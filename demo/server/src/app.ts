import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import { errorCodes, limits, operations, schemas } from "@lucidnodes/memory-contracts";
import { MemoryApiError, type Memory, type MemoryClient } from "@lucidnodes/memory";

const identities = { Mira: "demo-mira", Riley: "demo-riley" } as const;
type Alias = keyof typeof identities;
type Session = { alias: Alias; userId: string; csrf: string; generation: string; expires: number };
type SessionHit = { token: string; state: Session };
type Event = { route: string; method: string; status: number; request_id: string; duration_ms: number };
export type DemoOptions = {
  client: MemoryClient;
  origin: string;
  sessionTtlMs?: number;
  now?: () => number;
  log?: (event: Event) => void;
};

const cookie = "memory_demo_session";
const defaultTtl = 30 * 60_000;
const cap = 256;
const csrfHeader = "x-memory-csrf";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const parseBody = express.raw({ type: () => true, limit: limits.body, inflate: false });
const messages: Record<string, string> = {
  session_required: "Select a demo identity to continue.",
  origin_rejected: "Open the demo at its configured address.",
  csrf_rejected: "Reload the page before trying again.",
  scope_mismatch: "The requested user differs from the current demo session.",
  validation_error: "Check the request fields.",
  revision_conflict: "This memory changed before the edit could be applied.",
  invalid_cursor: "The page cursor is no longer valid.",
  unavailable: "The Memory service is unavailable.",
  not_found: "This record is unavailable in the current scope.",
  idempotency_conflict: "This create key already identifies a different request.",
  payload_too_large: "The request exceeds the size limit.",
  unsupported_media_type: "Send uncompressed UTF-8 JSON.",
  internal_error: "The request could not be completed.",
  forbidden_header: "Only host session credentials are accepted.",
  sessions_full: "The demo has reached its active session limit.",
};
const knownCodes = new Set<string>(errorCodes);

class HostError extends Error {
  constructor(readonly status: number, readonly code: string, readonly requestId?: string) {
    super(messages[code] ?? messages.internal_error);
  }
}

const badInput = () => new HostError(400, "validation_error");
const noSession = () => new HostError(401, "session_required");
const missing = () => new HostError(404, "not_found");

function validate<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw badInput();
  return result.data;
}

function values(request: Request, name: string): string[] {
  return request.headersDistinct[name] ?? [];
}

function query(request: Request): Record<string, unknown> {
  const start = request.originalUrl.indexOf("?");
  const raw = start === -1 ? "" : request.originalUrl.slice(start + 1);
  const data = Object.create(null) as Record<string, unknown>;
  if (!raw) return data;
  const decode = (value: string) => decodeURIComponent(value.replaceAll("+", " "));
  for (const entry of raw.split("&")) {
    const i = entry.indexOf("=");
    if (i < 1) throw badInput();
    const name = decode(entry.slice(0, i));
    if (Object.hasOwn(data, name)) throw badInput();
    const value = decode(entry.slice(i + 1));
    data[name] = name === "limit" && /^(?:[1-9][0-9]?|100)$/.test(value) ? Number(value) : value;
  }
  return data;
}

function noQuery(request: Request): void {
  if (Object.keys(query(request)).length) throw badInput();
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw badInput();
  return value as Record<string, unknown>;
}

function withScope(value: unknown, session: Session): Record<string, unknown> {
  const fields = object(value);
  if (Object.hasOwn(fields, "user_id")) {
    const asserted = validate(schemas.UserQuery, { user_id: fields.user_id });
    if (asserted.user_id !== session.userId) throw new HostError(403, "scope_mismatch");
  }
  return { ...fields, user_id: session.userId };
}

function readJson(request: Request, response: Response): Promise<unknown> {
  const [type, ...extra] = values(request, "content-type");
  const contentEncoding = values(request, "content-encoding");
  if (!type || extra.length || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type) ||
      contentEncoding.length > 1 || (contentEncoding[0] && contentEncoding[0].toLowerCase() !== "identity")) {
    throw new HostError(415, "unsupported_media_type");
  }
  return new Promise((resolve, reject) => {
    parseBody(request, response, (error?: unknown) => {
      if (error) return reject(error);
      try {
        if (!Buffer.isBuffer(request.body)) throw badInput();
        resolve(JSON.parse(utf8.decode(request.body)) as unknown);
      } catch {
        reject(badInput());
      }
    });
  });
}

function wire(item: Memory, userId: string) {
  if (item.userId !== userId) throw new HostError(503, "unavailable");
  return {
    id: item.id, user_id: item.userId, created_at: item.createdAt, updated_at: item.updatedAt,
    text: item.text, metadata: item.metadata,
    ...(item.sourceRef === undefined ? {} : { source_ref: item.sourceRef }),
    ...(item.revision === undefined ? {} : { revision: item.revision }),
  };
}

function actor(state: Session) {
  return { alias: state.alias, userId: state.userId, csrf: state.csrf, generation: state.generation };
}

function sessionToken(request: Request): string | undefined {
  const [sessionCookie, ...duplicates] = values(request, "cookie").flatMap((header) => header.split(";"))
    .map((field) => field.trim()).filter((field) => field.startsWith(cookie + "="));
  if (sessionCookie === undefined || duplicates.length > 0) return;
  const token = sessionCookie.slice(cookie.length + 1);
  if (/^[a-f0-9]{64}$/.test(token)) return token;
}

export function createDemoApp(options: DemoOptions) {
  const sessionTtl = options.sessionTtlMs ?? defaultTtl;
  const clock = options.now ?? Date.now;
  const sessions = new Map<string, Session>();
  const cookiePolicy = { httpOnly: true, sameSite: "strict" as const, secure: options.origin.startsWith("https:"), path: "/api" };
  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.enable("case sensitive routing");
  app.enable("strict routing");
  app.set("query parser", false);

  function find(request: Request): SessionHit | undefined {
    const token = sessionToken(request);
    if (!token) return;
    const state = sessions.get(token);
    if (!state) return;
    if (state.expires <= clock()) {
      sessions.delete(token);
      return;
    }
    return { token, state };
  }

  async function readProtectedJson(request: Request, response: Response, session: Session) {
    const body = await readJson(request, response);
    if (find(request)?.state !== session) throw noSession();
    return body;
  }

  function sameOrigin(request: Request, session?: Session): void {
    const [origin, ...other] = values(request, "origin");
    if (origin !== options.origin || other.length) throw new HostError(403, "origin_rejected");
    if (!session) return;
    const supplied = values(request, csrfHeader);
    const token = supplied[0];
    if (supplied.length !== 1 || !token || !/^[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(Buffer.from(token), Buffer.from(session.csrf))) throw new HostError(403, "csrf_rejected");
  }

  function endpoint(method: "get" | "post" | "patch" | "delete", route: string,
    handle: (request: Request, response: Response) => Promise<void> | void) {
    app[method](route.replace("{id}", ":id"), (request: Request, response: Response, next: NextFunction) => {
      if (request.method !== method.toUpperCase()) return next();
      response.locals.route = route;
      void Promise.resolve().then(() => handle(request, response)).catch(next);
    });
  }

  app.use((request: Request, response: Response, next: NextFunction) => {
    const requestId = randomUUID();
    const started = performance.now();
    response.setHeader("X-Request-Id", requestId);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.once("finish", () => options.log?.({
      route: String(response.locals.route ?? "unmatched"), method: request.method, status: response.statusCode,
      request_id: String(response.getHeader("X-Request-Id")), duration_ms: Math.round(performance.now() - started),
    }));
    if (values(request, "authorization").length) return next(new HostError(400, "forbidden_header"));
    next();
  });

  endpoint("get", "/api/demo/health", async (request, response) => {
    noQuery(request);
    try {
      await options.client.health();
      await options.client.ready();
      response.json({ status: "ok", service: "ready" });
    } catch {
      response.status(503).json({ status: "ok", service: "unavailable" });
    }
  });
  endpoint("get", "/api/demo/session", (request, response) => {
    noQuery(request);
    const hit = find(request);
    response.json({ session: hit ? actor(hit.state) : null });
  });
  endpoint("post", "/api/demo/session", async (request, response) => {
    noQuery(request);
    const previous = find(request);
    sameOrigin(request, previous?.state);
    const body = object(await readJson(request, response));
    const alias = body.alias;
    if (Object.keys(body).length !== 1 || (alias !== "Mira" && alias !== "Riley")) throw badInput();
    const now = clock();
    for (const [token, state] of sessions) if (state.expires <= now) sessions.delete(token);
    if (previous) {
      if (sessions.get(previous.token) !== previous.state) throw noSession();
      sessions.delete(previous.token);
    }
    if (sessions.size >= cap) throw new HostError(503, "sessions_full");
    const token = randomBytes(32).toString("hex");
    const state = { alias, userId: identities[alias], csrf: randomBytes(32).toString("hex"),
      generation: randomUUID(), expires: now + sessionTtl } satisfies Session;
    sessions.set(token, state);
    response.cookie(cookie, token, { ...cookiePolicy, maxAge: sessionTtl }).json({ session: actor(state) });
  });
  endpoint("delete", "/api/demo/session", (request, response) => {
    noQuery(request);
    const hit = find(request);
    if (!hit) throw noSession();
    sameOrigin(request, hit.state);
    sessions.delete(hit.token);
    response.clearCookie(cookie, cookiePolicy).status(204).end();
  });

  app.use("/api/memory", (request: Request, response: Response, next: NextFunction) => {
    response.locals.route = "/api/memory";
    try {
      const hit = find(request);
      if (!hit) throw noSession();
      if (request.method !== "GET" && request.method !== "HEAD") sameOrigin(request, hit.state);
      response.locals.session = hit.state;
      next();
    } catch (error) {
      next(error);
    }
  });

  for (const operation of operations) {
    endpoint(operation.method, "/api/memory" + operation.path, async (request, response) => {
      const session = response.locals.session as Session;
      const userId = session.userId;
      if (!("query" in operation)) noQuery(request);
      switch (operation.id) {
        case "health":
          response.json(await options.client.health());
          return;
        case "ready":
          response.json(await options.client.ready());
          return;
        case "addMemory": {
          const tokens = values(request, "idempotency-key");
          if (tokens.length !== 1) throw badInput();
          const idempotencyKey = validate(schemas.IdempotencyKey, tokens[0]);
          const data = validate(schemas.Add, withScope(await readProtectedJson(request, response, session), session));
          const receipt = await options.client.add({ userId, text: data.text,
            ...(data.metadata === undefined ? {} : { metadata: data.metadata }),
            ...(data.source_ref === undefined ? {} : { sourceRef: data.source_ref }) }, { idempotencyKey });
          response.status(201).json({ id: receipt.id, created_at: receipt.createdAt });
          return;
        }
        case "listMemories": {
          const data = validate(schemas.ListQuery, withScope(query(request), session));
          const page = await options.client.list({ userId,
            ...(data.limit === undefined ? {} : { limit: data.limit }),
            ...(data.cursor === undefined ? {} : { cursor: data.cursor }) });
          response.json({ items: page.items.map((item) => wire(item, userId)), next_cursor: page.nextCursor });
          return;
        }
        case "searchMemories": {
          const data = validate(schemas.Search, withScope(await readProtectedJson(request, response, session), session));
          const result = await options.client.search({
            userId, query: data.query,
            ...(data.limit === undefined ? {} : { limit: data.limit }),
            ...(data.source_ref === undefined ? {} : { sourceRef: data.source_ref }),
            ...(data.created_from === undefined ? {} : { createdFrom: data.created_from }),
            ...(data.metadata_equals === undefined ? {} : { metadataEquals: data.metadata_equals }),
            ...(data.explain === true ? { explain: true } : {}),
          });
          const items = result.items.map((item) => wire(item, userId));
          if (data.explain !== true) {
            response.json({ items });
            return;
          }
          const explanation = schemas.SearchExplanation.safeParse({
            mode: result.explanation?.mode,
            matched_on: result.explanation?.matchedOn,
            source_filter_applied: result.explanation?.sourceFilterApplied,
          });
          if (!explanation.success || explanation.data.source_filter_applied !== (data.source_ref !== undefined)) {
            throw new MemoryApiError("response");
          }
          response.json({ items, explanation: explanation.data });
          return;
        }
        case "getPreviousMemory": {
          validate(schemas.UserQuery, withScope(query(request), session));
          const { id } = validate(schemas.IdPath, request.params);
          if (!options.client.previous) throw new HostError(503, "unavailable");
          const { currentRevision, previous } = await options.client.previous({ id, userId });
          response.json({ current_revision: currentRevision, previous: previous === null ? null : {
            revision: previous.revision, text: previous.text, metadata: previous.metadata, updated_at: previous.updatedAt,
          } });
          return;
        }
        case "getMemory":
        case "patchMemory":
        case "deleteMemory": {
          validate(schemas.UserQuery, withScope(query(request), session));
          const { id } = validate(schemas.IdPath, request.params);
          if (operation.id === "deleteMemory") {
            await options.client.delete({ userId, id });
            response.status(204).end();
          } else if (operation.id === "patchMemory") {
            const data = validate(schemas.Patch, await readProtectedJson(request, response, session));
            const patch = {
              ...(data.text === undefined ? {} : { text: data.text }),
              ...(data.metadata === undefined ? {} : { metadata: data.metadata }),
              ...(data.if_revision === undefined ? {} : { ifRevision: data.if_revision }),
              ...(data.retain_previous === undefined ? {} : { retainPrevious: data.retain_previous }),
            };
            response.json(wire(await options.client.update({ userId, id, patch }), userId));
          } else {
            response.json(wire(await options.client.get({ userId, id }), userId));
          }
        }
      }
    });
  }

  app.use((_request: Request, _response: Response, next: NextFunction) => next(missing()));
  app.use(handleDemoError);
  return app;
}

export const handleDemoError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) return next(new Error("Could not complete the response."));
  let failure = error instanceof HostError ? error : new HostError(500, "internal_error");
  if (error instanceof URIError) failure = badInput();
  if (typeof error === "object" && error !== null && "type" in error) {
    if (error.type === "entity.too.large") failure = new HostError(413, "payload_too_large");
    if (error.type === "encoding.unsupported") failure = new HostError(415, "unsupported_media_type");
    if (error.type === "request.aborted" || error.type === "request.size.invalid") failure = badInput();
  }
  if (error instanceof MemoryApiError) {
    const upstreamId = schemas.RequestId.safeParse(error.requestId);
    const requestId = upstreamId.success ? upstreamId.data : undefined;
    if (error.kind === "http" && error.status && error.code && knownCodes.has(error.code) && error.status !== 401) {
      failure = new HostError(error.status, error.code, requestId);
    } else {
      failure = new HostError(503, "unavailable", requestId);
    }
  }
  if (failure.requestId) response.setHeader("X-Request-Id", failure.requestId);
  response.status(failure.status).json({
    error: { code: failure.code, message: failure.message, request_id: response.getHeader("X-Request-Id") },
  });
};
