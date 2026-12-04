import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { limits, operations, schemas, type ErrorCode } from "@lucidnodes/memory-contracts";
import { listCursors } from "./cursor.js";
import { databaseStatus } from "./database.js";
import { MemoryStore } from "./storage.js";

const messages: Record<ErrorCode, string> = {
  validation_error: "Check the request fields.",
  revision_conflict: "This memory changed before the edit could be applied.",
  invalid_cursor: "The page cursor is invalid for this scope.",
  unauthenticated: "A valid bearer credential is required.",
  not_found: "The resource was not found.",
  idempotency_conflict: "The idempotency key already identifies a different request.",
  payload_too_large: "The request exceeds the size limit.",
  unsupported_media_type: "Send uncompressed UTF-8 application/json.",
  internal_error: "The request could not be completed.",
  unavailable: "The service is unavailable.",
};

class HttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode) {
    super(messages[code]);
  }
}

const badRequest = () => new HttpError(400, "validation_error");
const missing = () => new HttpError(404, "not_found");
const unavailable = () => new HttpError(503, "unavailable");
const unsupported = () => new HttpError(415, "unsupported_media_type");
const authFailure = () => new HttpError(401, "unauthenticated");

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequest();
  return result.data;
}

function headers(request: Request, name: string): string[] {
  return request.headersDistinct[name] ?? [];
}

function queryValues(request: Request): Record<string, string | number> {
  const query = Object.create(null) as Record<string, string | number>;
  const separator = request.originalUrl.indexOf("?");
  if (separator === -1 || separator === request.originalUrl.length - 1) return query;
  const decode = (value: string) => decodeURIComponent(value.replaceAll("+", " "));
  for (const field of request.originalUrl.slice(separator + 1).split("&")) {
    const equals = field.indexOf("=");
    if (equals < 1) throw badRequest();
    const key = decode(field.slice(0, equals));
    const value = decode(field.slice(equals + 1));
    if (Object.hasOwn(query, key)) throw badRequest();
    query[key] = key === "limit" && /^(?:[1-9][0-9]?|100)$/.test(value) ? Number(value) : value;
  }
  return query;
}

const parseRaw = express.raw({ type: () => true, limit: limits.body, inflate: false });
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readJson(request: Request, response: Response): Promise<unknown> {
  const [contentType, ...otherTypes] = headers(request, "content-type");
  const encodings = headers(request, "content-encoding");
  if (!contentType || otherTypes.length || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentType) ||
      encodings.length > 1 || (encodings[0] && encodings[0].toLowerCase() !== "identity")) {
    throw unsupported();
  }
  return new Promise((resolve, reject) => {
    parseRaw(request, response, (error?: unknown) => {
      if (error) {
        reject(error);
        return;
      }
      try {
        if (!Buffer.isBuffer(request.body)) throw badRequest();
        resolve(JSON.parse(utf8.decode(request.body)) as unknown);
      } catch {
        reject(badRequest());
      }
    });
  });
}

export type Principal = { key: string; workspace: string };
export type RequestEvent = { request_id: string; route: string; status: number; duration_ms: number; error_code?: ErrorCode };
export type MemoryAppOptions = {
  pool: Pool;
  principals: readonly Principal[];
  cursorSecret: string;
  accepting?: () => boolean;
  log?: (event: RequestEvent) => void;
};

const hash = (key: string) => createHash("sha256").update(key, "utf8").digest();

export function requireAuthority(value: unknown): string {
  if (typeof value !== "string" || !value) throw authFailure();
  return value;
}

export function createMemoryApp(options: MemoryAppOptions) {
  const app = express();
  const store = new MemoryStore(options.pool);
  const cursors = listCursors(options.cursorSecret);
  const principals = new Map<string, string>();
  for (const principal of options.principals) {
    const fingerprint = hash(principal.key).toString("hex");
    if (!principal.key || !principal.workspace || principals.has(fingerprint)) {
      throw new Error("Invalid principal configuration.");
    }
    principals.set(fingerprint, principal.workspace);
  }
  const credentials = [...principals].map(([fingerprint, workspace]) => ({
    digest: Buffer.from(fingerprint, "hex"), workspace,
  }));

  function workspace(request: Request): string {
    const [authorization, ...extras] = headers(request, "authorization");
    const key = authorization?.match(/^Bearer ([A-Za-z0-9._~-]{1,512})$/i)?.[1];
    if (!key || extras.length) throw authFailure();
    const digest = hash(key);
    let match: string | undefined;
    for (const entry of credentials) {
      if (timingSafeEqual(digest, entry.digest)) match = entry.workspace;
    }
    if (!match) throw authFailure();
    return match;
  }

  async function requireReady() {
    if (options.accepting?.() === false || await databaseStatus(options.pool) !== "ready") throw unavailable();
  }

  app.disable("x-powered-by");
  app.disable("etag");
  app.enable("case sensitive routing");
  app.enable("strict routing");
  app.set("query parser", false);
  app.use((_request: Request, response: Response, next: NextFunction) => {
    const requestId = randomUUID();
    const started = performance.now();
    response.setHeader("X-Request-Id", requestId);
    response.setHeader("Cache-Control", "no-store");
    response.once("finish", () => {
      const errorCode = response.locals.errorCode as ErrorCode | undefined;
      options.log?.({
        request_id: requestId, route: String(response.locals.route ?? "unmatched"),
        status: response.statusCode, duration_ms: Math.round(performance.now() - started),
        ...(errorCode === undefined ? {} : { error_code: errorCode }),
      });
    });
    next();
  });

  app.use("/v1/memories", (request: Request, response: Response, next: NextFunction) => {
    response.locals.route = "/v1/memories";
    try {
      response.locals.workspace = workspace(request);
      next();
    } catch (error) {
      next(error);
    }
  });

  for (const operation of operations) {
    const path = operation.path.replace("{id}", ":id");
    app[operation.method](path, (request: Request, response: Response, next: NextFunction) => {
      if (request.method !== operation.method.toUpperCase()) {
        next();
        return;
      }
      response.locals.route = operation.path;
      async function respond() {
        const workspaceValue: unknown = response.locals.workspace;
        const query = queryValues(request);
        if (!("query" in operation) && Object.keys(query).length) throw badRequest();

        if (operation.id === "health" || operation.id === "ready") {
          if (operation.id === "ready") await requireReady();
          response.status(200).json({ status: "ok" });
          return;
        }
        const authority = requireAuthority(workspaceValue);
        switch (operation.id) {
          case "addMemory": {
            const keyValues = headers(request, "idempotency-key");
            if (keyValues.length !== 1) throw badRequest();
            const key = parse(schemas.IdempotencyKey, keyValues[0]);
            const body = parse(schemas.Add, await readJson(request, response));
            await requireReady();
            const result = await store.add({ workspace: authority, user: body.user_id }, key, body);
            if (!result) throw new HttpError(409, "idempotency_conflict");
            response.status(201).json(result);
            return;
          }
          case "listMemories": {
            const input = parse(schemas.ListQuery, query);
            const scope = { workspace: authority, user: input.user_id };
            const position = input.cursor === undefined ? undefined : cursors.decode(scope, input.cursor);
            if (input.cursor !== undefined && !position) throw new HttpError(400, "invalid_cursor");
            await requireReady();
            const limit = input.limit ?? limits.defaultPage;
            const items = await store.list(scope, limit, position);
            const next = items.length > limit && items[limit - 1];
            response.status(200).json({ items: items.slice(0, limit), next_cursor: next ? cursors.encode(scope, next) : null });
            return;
          }
          case "searchMemories": {
            const body = parse(schemas.Search, await readJson(request, response));
            await requireReady();
            const items = await store.search(
              { workspace: authority, user: body.user_id }, body.query, body.limit ?? limits.defaultPage,
              body.source_ref, body.created_from, body.metadata_equals,
            );
            response.status(200).json({
              items,
              ...(body.explain === true ? { explanation: {
                mode: "lexical", matched_on: "live_text", source_filter_applied: body.source_ref !== undefined,
              } } : {}),
            });
            return;
          }
          case "getPreviousMemory": {
            const { user_id: user } = parse(schemas.UserQuery, query);
            const { id } = parse(schemas.IdPath, request.params);
            await requireReady();
            const previous = await store.previous({ workspace: authority, user }, id);
            if (!previous) throw missing();
            response.status(200).json(previous);
            return;
          }
          case "getMemory":
          case "patchMemory":
          case "deleteMemory": {
            const { user_id: user } = parse(schemas.UserQuery, query);
            const { id } = parse(schemas.IdPath, request.params);
            const scope = { workspace: authority, user };
            const patch = operation.id === "patchMemory" ? parse(schemas.Patch, await readJson(request, response)) : undefined;
            await requireReady();
            if (operation.id === "deleteMemory") {
              if (!await store.delete(scope, id)) throw missing();
              response.status(204).end();
              return;
            }
            const result = patch ? await store.patch(scope, id, patch) : await store.get(scope, id);
            if (result === "conflict") throw new HttpError(409, "revision_conflict");
            if (!result) throw missing();
            response.status(200).json(result);
          }
        }
      }
      void respond().catch(next);
    });
  }
  app.use((_request: Request, _response: Response, next: NextFunction) => next(missing()));

  app.use(handleRequestError);
  return app;
}

export const handleRequestError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(new Error("The response could not be completed."));
    return;
  }
  let failure = error instanceof HttpError ? error : new HttpError(500, "internal_error");
  if (error instanceof URIError) failure = badRequest();
  if (typeof error === "object" && error !== null && "type" in error) {
    if (error.type === "entity.too.large") failure = new HttpError(413, "payload_too_large");
    if (error.type === "encoding.unsupported") failure = unsupported();
    if (error.type === "request.aborted" || error.type === "request.size.invalid") failure = badRequest();
  }
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" &&
      (error.code === "55P03" || /^(?:08|57P|ECONN|ETIMEDOUT)/.test(error.code))) failure = unavailable();
  response.locals.errorCode = failure.code;
  if (failure.status === 401) response.setHeader("WWW-Authenticate", "Bearer");
  response.status(failure.status).json({
    error: { code: failure.code, message: failure.message, request_id: response.getHeader("X-Request-Id") },
  });
};
