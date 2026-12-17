import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import { errorCodes, limits, matchesAssistantApplyReceipt, operations, schemas, type AssistantApplyInput, type AssistantApplyReceipt } from "@lucidllm/memory-contracts";
import { MemoryApiError, type AssistantResolveResult, type Memory, type MemoryAssistantWriteClient, type MemoryClient, type MemoryRevisionClient, type PreviousVersion, type SearchMode } from "@lucidllm/memory";

function wireEvidence({ sourceRef, evidenceRefs }: { sourceRef?: string; evidenceRefs?: string[] }) {
  return {
    ...(sourceRef === undefined ? {} : { source_ref: sourceRef }),
    ...(evidenceRefs === undefined ? {} : { evidence_refs: evidenceRefs }),
  };
}

function wireVersion(version: PreviousVersion) {
  return {
    revision: version.revision, text: version.text, metadata: version.metadata, updated_at: version.updatedAt,
    ...(version.evidenceRefs === undefined ? {} : { evidence_refs: version.evidenceRefs }),
  };
}

const identities = { Mira: "demo-mira", Riley: "demo-riley" } as const;
type Alias = keyof typeof identities;
type PreferenceScope = { workspace: string; principal: string; key: string };
type Review = {
  handle: string; scope: PreferenceScope; requestKey: string;
  input: AssistantApplyInput; expires: number; timer: NodeJS.Timeout;
};
type Dispatch = Pick<Review, "handle" | "scope"> & Pick<AssistantApplyInput, "action"> & (
  | { state: "sending" | "unknown"; review: Review }
  | { state: "saved"; receipt: AssistantApplyReceipt }
);
type Session = {
  alias: Alias; userId: string; csrf: string; generation: string; expires: number;
  preparation?: number; review?: Review; dispatch?: Dispatch;
};
type SessionHit = { token: string; state: Session };
type Event = { route: string; method: string; status: number; request_id: string; duration_ms: number };
export type DemoOptions = {
  client: MemoryClient<SearchMode>;
  origin: string;
  assistant?: (userId: string, query: string) => Promise<unknown>;
  assistantReader?: Pick<MemoryRevisionClient, "get" | "history">;
  resolvePreference?: (userId: string) => Promise<AssistantResolveResult>;
  preferenceScope?: (userId: string) => PreferenceScope;
  applyPreference?: MemoryAssistantWriteClient["applyAssistantWrite"];
  applyPreferenceDelete?: MemoryAssistantWriteClient["applyAssistantWrite"];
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
  retention_conflict: "A reviewed memory no longer matches the retention selector.",
  consolidation_conflict: "This consolidation cannot be applied to the reviewed pair.",
  revision_conflict: "This memory changed before the edit could be applied.",
  history_hold: "A history hold prevents deletion. Check with the operator before reviewing again.",
  invalid_cursor: "The page cursor is no longer valid.",
  unavailable: "The Memory service is unavailable.",
  source_review_required: "Before editing, check the creation source in Memory details and use Inspect evidence for evidence IDs. If you need help, consult the operator.",
  unchanged: "The proposed text already matches the saved preference.",
  preference_pending: "Wait for the previous confirmation or reconcile its outcome.",
  outcome_unknown: "The change may have taken effect. Reconcile the same review in this session.",
  key_taken: "This response style is no longer available for creation.",
  review_expired: "The review expired. Check the current response style again.",
  semantic_unavailable: "Semantic retrieval is unavailable.",
  semantic_scope_too_large: "Use search filters to narrow the indexed collection.",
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
    ...(item.evidenceRefs === undefined ? {} : { evidence_refs: item.evidenceRefs }),
  };
}

function actor(state: Session, { assistant, assistantReader, resolvePreference, preferenceScope, applyPreference }: DemoOptions) {
  const preference = assistant && assistantReader && resolvePreference;
  return { alias: state.alias, userId: state.userId, csrf: state.csrf, generation: state.generation,
    ...(assistant ? { assistant: true } : {}),
    ...(preference ? { preference: true } : {}),
    ...(preference && preferenceScope ? { preferenceReview: true, preferenceDeletePreview: true, preferenceDeleteReview: true } : {}),
    ...(preference && preferenceScope && applyPreference ? { preferenceConfirm: true } : {}) };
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

  function discard(state: Session) {
    clearTimeout(state.review?.timer);
    delete state.review;
  }

  function remove(token: string, state: Session) {
    discard(state);
    if (state.dispatch && state.dispatch.state !== "saved") clearTimeout(state.dispatch.review.timer);
    delete state.dispatch;
    sessions.delete(token);
  }

  function find(request: Request): SessionHit | undefined {
    const token = sessionToken(request);
    if (!token) return;
    const state = sessions.get(token);
    if (!state) return;
    if (state.expires <= clock()) {
      remove(token, state);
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
    response.json({ session: hit ? actor(hit.state, options) : null });
  });
  endpoint("post", "/api/demo/session", async (request, response) => {
    noQuery(request);
    const previous = find(request);
    sameOrigin(request, previous?.state);
    const body = object(await readJson(request, response));
    const alias = body.alias;
    if (Object.keys(body).length !== 1 || (alias !== "Mira" && alias !== "Riley")) throw badInput();
    const now = clock();
    for (const [token, state] of sessions) if (state.expires <= now) remove(token, state);
    if (previous) {
      if (sessions.get(previous.token) !== previous.state) throw noSession();
      remove(previous.token, previous.state);
    }
    if (sessions.size >= cap) throw new HostError(503, "sessions_full");
    const token = randomBytes(32).toString("hex");
    const state = { alias, userId: identities[alias], csrf: randomBytes(32).toString("hex"),
      generation: randomUUID(), expires: now + sessionTtl } satisfies Session;
    sessions.set(token, state);
    response.cookie(cookie, token, { ...cookiePolicy, maxAge: sessionTtl }).json({ session: actor(state, options) });
  });
  endpoint("delete", "/api/demo/session", (request, response) => {
    noQuery(request);
    const hit = find(request);
    if (!hit) throw noSession();
    sameOrigin(request, hit.state);
    remove(hit.token, hit.state);
    response.clearCookie(cookie, cookiePolicy).status(204).end();
  });

  endpoint("post", "/api/demo/assistant", async (request, response) => {
    if (!options.assistant) throw missing();
    const hit = find(request);
    if (!hit) throw noSession();
    sameOrigin(request, hit.state);
    noQuery(request);
    const body = await readProtectedJson(request, response, hit.state);
    const { query } = validate(schemas.Search.pick({ query: true }), body);
    let result;
    try {
      result = await options.assistant(hit.state.userId, query);
    } catch {
      throw new HostError(503, "unavailable");
    }
    if (find(request)?.state !== hit.state) throw noSession();
    response.json(result);
  });

  let sequence = 0;
  const preference = "/api/demo/assistant/preference";
  const revisionGuard = schemas.Memory.pick({ id: true, revision: true }).required().strict();
  const deletionEffect = "Deleting this response style would remove its text, evidence and retained history and permanently retire its key.";
  const proposal = schemas.Memory.pick({ text: true }).strict();
  const reviewHandle = proposal.omit({ text: true }).extend({ handle: schemas.AssistantResolveInput.shape.key });

  const putConflicts = new Set(["key_taken", "revision_conflict", "source_review_required", "unchanged", "review_expired"]);
  for (const [path, action, retry] of [
    ["/confirm", "put", false], ["/reconcile", "put", true],
    ["/confirm-delete", "delete", false], ["/reconcile-delete", "delete", true],
  ] as const) {
    endpoint("post", preference + path, async (request, response) => {
      const { assistant, assistantReader, resolvePreference, preferenceScope } = options;
      const applyPreference = action === "delete" ? options.applyPreferenceDelete : options.applyPreference;
      if (!assistant || !assistantReader || !resolvePreference || !preferenceScope || !applyPreference) throw missing();
      const hit = find(request);
      if (!hit) throw noSession();
      const session = hit.state;
      sameOrigin(request, session);
      noQuery(request);
      const { handle } = validate(reviewHandle, await readProtectedJson(request, response, session));
      const saved = retry ? session.dispatch : session.review;
      if (saved?.handle !== handle) throw missing();
      // Keep the action bound to the handle even after dropping the reviewed payload.
      if (("input" in saved ? saved.input.action : saved.action) !== action) throw missing();
      const { scope } = saved;
      try {
        const current = preferenceScope(session.userId);
        if (scope.key !== current.key || scope.workspace !== current.workspace || scope.principal !== current.principal) {
          throw new Error();
        }
      } catch {
        if (!retry) discard(session);
        throw new HostError(503, retry ? "outcome_unknown" : "unavailable");
      }
      if (find(request)?.state !== session) throw noSession();
      let review: Review;
      if ("state" in saved) {
        if (saved.state === "sending") throw new HostError(409, "preference_pending");
        if (saved.state === "saved") {
          response.json(saved.receipt);
          return;
        }
        review = saved.review;
      } else {
        // Consume before the first asynchronous call. Never reuse this handle for a new approval.
        discard(session);
        const now = clock();
        if (saved.expires <= now) throw missing();
        review = saved;
        review.timer = setTimeout(() => remove(hit.token, session), session.expires - now).unref();
      }
      const pastDeadline = clock() >= review.expires;
      session.dispatch = { state: "sending", handle, scope, action, review };
      let receipt: AssistantApplyReceipt;
      try {
        const { user_id, expires_at, ...change } = structuredClone(review.input);
        receipt = schemas.AssistantApplyReceipt.parse(await applyPreference({
          ...change, userId: user_id, expiresAt: expires_at, idempotencyKey: review.requestKey,
        }));
        if (!matchesAssistantApplyReceipt(review.input, receipt)) throw new Error();
      } catch (error) {
        if (find(request)?.state !== session) throw noSession();
        // A retry can overtake the original. Holds can lift, and an early expiry
        // can mean the deadline is still too far ahead of the service clock.
        if (error instanceof MemoryApiError && error.kind === "http" && (
          (!retry && [400, 401, 403, 404, 409, 413, 415].includes(error.status ?? 0)) ||
          (error.status === 409 && (action === "put"
            ? putConflicts.has(error.code ?? "")
            : error.code === "revision_conflict" || (error.code === "review_expired" && pastDeadline)))
        )) {
          clearTimeout(review.timer);
          delete session.dispatch;
          throw error;
        }
        session.dispatch.state = "unknown";
        throw new HostError(503, "outcome_unknown");
      }
      if (find(request)?.state !== session) throw noSession();
      clearTimeout(review.timer);
      session.dispatch = { state: "saved", handle, scope, action, receipt };
      response.json(receipt);
    });
  }

  for (const action of ["", "/prepare", "/cancel", "/preview-delete", "/prepare-delete"]) {
    endpoint("post", preference + action, async (request, response) => {
      const { assistant, assistantReader, resolvePreference, preferenceScope } = options;
      if (!assistant || !assistantReader || !resolvePreference || (action && !preferenceScope)) throw missing();
      const hit = find(request);
      if (!hit) throw noSession();
      const session = hit.state;
      sameOrigin(request, session);
      noQuery(request);
      // Order by arrival, even when the older request body finishes streaming last.
      const order = ++sequence;
      const body = await readProtectedJson(request, response, session);
      if (action === "/cancel") {
        const { handle } = validate(reviewHandle, body);
        if (session.review?.handle !== handle) throw missing();
        const expired = session.review.expires <= clock();
        discard(session);
        if (expired) throw missing();
        response.status(204).end();
        return;
      }
      const guard = action === "/preview-delete" || action === "/prepare-delete" ? validate(revisionGuard, body) : undefined;
      const text = action === "/prepare" ? validate(proposal, body).text : undefined;
      const preparing = action === "/prepare" || action === "/prepare-delete";
      if (preparing) {
        if (session.dispatch && session.dispatch.state !== "saved") throw new HostError(409, "preference_pending");
        if (order < (session.preparation ?? 0)) throw missing();
        discard(session);
        session.preparation = order;
      } else if (!guard && Object.keys(object(body)).length) throw badInput();

      const { userId } = session;
      function checkSession() {
        if (find(request)?.state !== session) throw noSession();
        if (preparing && session.preparation !== order) throw missing();
      }
      try {
        const scope = action ? { ...preferenceScope!(userId) } : undefined;
        const target = schemas.AssistantResolveResult.parse(await resolvePreference(userId));
        checkSession();
        let current;
        if (target.state === "live") {
          const { id, revision } = target;
          if (guard && (id !== guard.id || revision !== guard.revision)) throw missing();
          const record = await assistantReader.get({ userId, id });
          checkSession();
          if (record.userId !== userId || record.id !== id || record.revision !== revision) throw missing();
          current = { ...target, text: schemas.Memory.shape.text.parse(record.text) };
          if (text !== undefined && (record.sourceRef !== undefined || record.evidenceRefs?.length)) {
            throw new HostError(409, "source_review_required");
          }
          if (current.text === text) throw new HostError(409, "unchanged");
        } else {
          current = target;
        }
        if (!scope) {
          response.json(current);
          return;
        }
        if (target.state === "retired") throw missing();
        const { key, workspace, principal } = preferenceScope!(userId);
        if (key !== scope.key || workspace !== scope.workspace || principal !== scope.principal) {
          throw new HostError(503, "unavailable");
        }
        const now = clock();
        if (now >= session.expires) throw noSession();
        if (guard) {
          if (current.state !== "live") throw missing();
          if (action === "/preview-delete") {
            response.json({
              id: current.id, revision: current.revision, text: current.text,
              warning: deletionEffect + " This preview does not check holds, reserve the revision or authorize deletion.",
            });
            return;
          }
        }
        const expires = Math.min(now + 300_000, session.expires);
        const input = schemas.AssistantApplyInput.parse({
          user_id: userId, namespace: "preferences", key, actor: session.alias === "Mira" ? "reviewer-1" : "reviewer-2",
          ...(guard ? { action: "delete" } : { action: "put", text }),
          expires_at: new Date(expires).toISOString(),
          expected: target.state === "live" ? { id: target.id, revision: target.revision } : "absent",
        });
        if (Buffer.byteLength(JSON.stringify(input)) > limits.body) throw new HostError(413, "payload_too_large");
        const handle = randomUUID();
        session.review = {
          handle, scope, input, expires, requestKey: randomUUID(),
          timer: setTimeout(() => discard(session), expires - now).unref(),
        };
        const proposalDetails = input.action === "delete" ? {
          action: input.action,
          warning: deletionEffect + " This review does not check holds, reserve the revision or authorize deletion.",
        } : { text };
        response.json({ current, ...proposalDetails, handle, expires_at: input.expires_at });
      } catch (error) {
        if (error instanceof HostError) throw error;
        if (error instanceof MemoryApiError && error.kind === "http" && error.status === 404) throw missing();
        throw new HostError(503, "unavailable");
      }
    });
  }

  endpoint("post", "/api/demo/assistant/inspect", async (request, response) => {
    const reader = options.assistantReader;
    if (!options.assistant || !reader) throw missing();
    const hit = find(request);
    if (!hit) throw noSession();
    sameOrigin(request, hit.state);
    noQuery(request);
    const body = await readProtectedJson(request, response, hit.state);
    const { id, revision } = validate(revisionGuard, body);
    const scope = { id, userId: hit.state.userId };
    try {
      const current = await reader.get(scope);
      if (find(request)?.state !== hit.state) throw noSession();
      if (current.id !== id || current.userId !== scope.userId || current.revision !== revision) throw missing();
      const history = await reader.history(scope);
      if (find(request)?.state !== hit.state) throw noSession();
      if (history.currentRevision !== revision) throw missing();
      response.json({
        current: { revision, evidence_refs: current.evidenceRefs ?? [] },
        retained: history.items.map((item) => ({ revision: item.revision, evidence_refs: item.evidenceRefs ?? [] })),
      });
    } catch (error) {
      if (error instanceof HostError) throw error;
      if (error instanceof MemoryApiError && error.kind === "http" && error.status === 404) throw missing();
      throw new HostError(503, "unavailable");
    }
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
    if (operation.protected && operation.permission === "assistant_writer") continue;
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
            ...(data.source_ref === undefined ? {} : { sourceRef: data.source_ref }),
            ...(data.evidence_refs === undefined ? {} : { evidenceRefs: data.evidence_refs }) }, { idempotencyKey });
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
            ...(data.mode === undefined ? {} : { mode: data.mode }),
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
          if (!explanation.success || explanation.data.mode !== (data.mode ?? "lexical") ||
              explanation.data.source_filter_applied !== (data.source_ref !== undefined)) {
            throw new MemoryApiError("response");
          }
          response.json({ items, explanation: explanation.data });
          return;
        }
        case "indexMemory": {
          const { id } = validate(schemas.IdPath, request.params);
          const data = validate(schemas.SemanticIndexInput, withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.indexMemory) throw new HostError(503, "semantic_unavailable");
          const result = await options.client.indexMemory({ id, userId, ifRevision: data.if_revision });
          response.json({ id: result.id, revision: result.revision });
          return;
        }
        case "semanticIndexCoverage": {
          validate(schemas.UserQuery, withScope(query(request), session));
          if (!options.client.semanticIndexCoverage) throw new HostError(503, "semantic_unavailable");
          const { scannedCount, indexedCount, truncated } = await options.client.semanticIndexCoverage({ userId });
          response.json({ scanned_count: scannedCount, indexed_count: indexedCount, truncated });
          return;
        }
        case "filteredSemanticIndexCoverage": {
          const data = validate(schemas.FilteredSemanticIndexCoverageInput,
            withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.filteredSemanticIndexCoverage) throw new HostError(503, "semantic_unavailable");
          const { scannedCount, matchingCount, indexedCount, truncated } = await options.client.filteredSemanticIndexCoverage({
            userId,
            ...(data.source_ref === undefined ? {} : { sourceRef: data.source_ref }),
            ...(data.created_from === undefined ? {} : { createdFrom: data.created_from }),
            ...(data.metadata_equals === undefined ? {} : { metadataEquals: data.metadata_equals }),
          });
          response.json({ scanned_count: scannedCount, matching_count: matchingCount, indexed_count: indexedCount, truncated });
          return;
        }
        case "discoverConsolidationCandidates": {
          validate(schemas.UserQuery, withScope(query(request), session));
          if (!options.client.discoverConsolidationCandidates) throw new HostError(503, "unavailable");
          const { groups, scannedCount, truncated } = await options.client.discoverConsolidationCandidates({ userId });
          response.json({ groups, scanned_count: scannedCount, truncated });
          return;
        }
        case "previewConsolidation": {
          const data = validate(schemas.ConsolidationPreviewInput, withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.previewConsolidation) throw new HostError(503, "unavailable");
          const { keep, remove, replacement } = await options.client.previewConsolidation({
            userId, keepId: data.keep_id, removeId: data.remove_id,
          });
          response.json({
            keep: { id: keep.id, revision: keep.revision, ...wireEvidence(keep) },
            remove: { id: remove.id, revision: remove.revision, ...wireEvidence(remove) },
            replacement: { text: replacement.text, metadata: replacement.metadata, ...wireEvidence(replacement) },
          });
          return;
        }
        case "decideConsolidation": {
          const data = validate(schemas.ConsolidationDecisionInput, withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.decideConsolidation) throw new HostError(503, "unavailable");
          const result = await options.client.decideConsolidation({
            userId, keepId: data.keep_id, removeId: data.remove_id, keepRevision: data.keep_revision,
            removeRevision: data.remove_revision, decision: data.decision,
          });
          response.json({
            keep_id: result.keepId, remove_id: result.removeId, keep_revision: result.keepRevision, decision: result.decision,
          });
          return;
        }
        case "previewEvidenceWithdrawal": {
          const data = validate(schemas.EvidenceWithdrawalPreviewInput,
            withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.previewEvidenceWithdrawal) throw new HostError(503, "unavailable");
          const result = await options.client.previewEvidenceWithdrawal({ userId, evidenceRef: data.evidence_ref });
          response.json({ review_token: result.reviewToken, items: result.items.map((item) => ({
            id: item.id, revision: item.revision, action: item.action, remaining_evidence_refs: item.remainingEvidenceRefs,
            retained_removed: item.retainedRemoved, retained_updated: item.retainedUpdated,
          })) });
          return;
        }
        case "applyEvidenceWithdrawal": {
          const data = validate(schemas.EvidenceWithdrawalApplyInput,
            withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.applyEvidenceWithdrawal) throw new HostError(503, "unavailable");
          const result = await options.client.applyEvidenceWithdrawal({
            userId, evidenceRef: data.evidence_ref, reviewToken: data.review_token, items: data.items,
          });
          response.json({ deleted_ids: result.deletedIds, kept_ids: result.keptIds });
          return;
        }
        case "applyRetention": {
          const data = validate(schemas.RetentionApplyInput, withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.applyRetention) throw new HostError(503, "unavailable");
          const result = await options.client.applyRetention({
            userId, createdThrough: data.created_through, items: data.items,
            ...(data.source_ref === undefined ? {} : { sourceRef: data.source_ref }),
            ...(data.metadata_equals === undefined ? {} : { metadataEquals: data.metadata_equals }),
          });
          response.json({ deleted_ids: result.deletedIds });
          return;
        }
        case "lookupEvidence": {
          const data = validate(schemas.EvidenceLookupInput, withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.lookupEvidence) throw new HostError(503, "unavailable");
          const result = await options.client.lookupEvidence({
            userId, evidenceRef: data.evidence_ref,
            ...(data.limit === undefined ? {} : { limit: data.limit }),
            ...(data.cursor === undefined ? {} : { cursor: data.cursor }),
          });
          response.json({
            items: result.items.map(({ id, currentRevision, live, retained }) => ({ id, current_revision: currentRevision, live, retained })),
            next_cursor: result.nextCursor,
          });
          return;
        }
        case "refreshProfile": {
          const data = validate(schemas.RefreshProfileInput, withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.refreshProfile) throw new HostError(503, "unavailable");
          const profile = await options.client.refreshProfile({ userId, keys: data.keys });
          response.json({ attributes: profile.attributes.map(({ key, value, evidence }) => ({
            key, value, evidence: { id: evidence.id, revision: evidence.revision, ...wireEvidence(evidence) },
          })) });
          return;
        }
        case "previewRetention": {
          const data = validate(schemas.RetentionPreviewInput, withScope(await readProtectedJson(request, response, session), session));
          if (!options.client.previewRetention) throw new HostError(503, "unavailable");
          const result = await options.client.previewRetention({
            userId, createdThrough: data.created_through,
            ...(data.limit === undefined ? {} : { limit: data.limit }),
            ...(data.cursor === undefined ? {} : { cursor: data.cursor }),
            ...(data.source_ref === undefined ? {} : { sourceRef: data.source_ref }),
            ...(data.metadata_equals === undefined ? {} : { metadataEquals: data.metadata_equals }),
          });
          response.json({
            items: result.items.map(({ id, revision, createdAt }) => ({ id, revision, created_at: createdAt })),
            has_more: result.hasMore,
            ...(result.nextCursor === undefined ? {} : { next_cursor: result.nextCursor }),
          });
          return;
        }
        case "getPreviousMemory": {
          validate(schemas.UserQuery, withScope(query(request), session));
          const { id } = validate(schemas.IdPath, request.params);
          if (!options.client.previous) throw new HostError(503, "unavailable");
          const { currentRevision, previous } = await options.client.previous({ id, userId });
          response.json({ current_revision: currentRevision, previous: previous === null ? null : wireVersion(previous) });
          return;
        }
        case "getMemoryHistory": {
          validate(schemas.UserQuery, withScope(query(request), session));
          const { id } = validate(schemas.IdPath, request.params);
          if (!options.client.history) throw new HostError(503, "unavailable");
          const { currentRevision, items } = await options.client.history({ id, userId });
          response.json({ current_revision: currentRevision, items: items.map((item) => ({
            ...wireVersion(item), ...(item.changeReason === undefined ? {} : { change_reason: item.changeReason }),
              ...(item.consolidatedFrom === undefined ? {} : { consolidated_from: item.consolidatedFrom }),
          })) });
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
              ...(data.retain_history === undefined ? {} : { retainHistory: data.retain_history }),
              ...(data.change_reason === undefined ? {} : { changeReason: data.change_reason }),
              ...(data.evidence_refs === undefined ? {} : { evidenceRefs: data.evidence_refs }),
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
