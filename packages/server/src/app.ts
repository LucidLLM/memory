import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { limits, memoryRoles, operations, schemas, type ErrorCode } from "@lucidllm/memory-contracts";
import { normalizeEmbedding } from "@lucidllm/memory-core";
import { staticCredentials, type AuthenticatedPrincipal, type CredentialRegistry, type Principal } from "./credentials.js";
import { evidenceCursors, listCursors, retentionCursors } from "./cursor.js";
import { databaseStatus } from "./database.js";
import { databaseOperationAvailability, type ReadinessGate } from "./readiness.js";
import { MemoryStore } from "./storage.js";
import { readAuditEventHeader, readAuditEventRange } from "./withdrawal-audit.js";

const messages: Record<ErrorCode, string> = {
  validation_error: "Check the request fields.",
  retention_conflict: "A reviewed memory no longer matches the retention selector.",
  history_hold: "An active history hold protects this scope from destructive changes.",
  consolidation_conflict: "This consolidation cannot be applied to the reviewed pair.",
  evidence_withdrawal_conflict: "The reviewed evidence withdrawal no longer matches the scope.",
  evidence_withdrawal_scope_too_large: "This evidence ID affects more records than can be reviewed in one withdrawal.",
  evidence_revoked: "This evidence ID has been withdrawn in this scope.",
  revision_conflict: "This memory changed before the edit could be applied.",
  key_taken: "This preference key has already been allocated.",
  review_expired: "The review is outside its allowed time window.",
  source_review_required: "Use a separately authorized read to review source_ref and evidence_refs on this revision before editing.",
  unchanged: "The proposed text matches the current text.",
  invalid_cursor: "The page cursor is invalid for this scope.",
  unauthenticated: "A valid bearer credential is required.",
  forbidden: "This credential cannot perform the requested operation.",
  not_found: "The resource was not found.",
  idempotency_conflict: "The idempotency key already identifies a different request.",
  payload_too_large: "The request exceeds the size limit.",
  unsupported_media_type: "Send uncompressed UTF-8 application/json.",
  internal_error: "The request could not be completed.",
  unavailable: "The service is unavailable.",
  semantic_unavailable: "Semantic retrieval is unavailable.",
  semantic_scope_too_large: "Use search filters to narrow the indexed collection.",
};

class HttpError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode) {
    super(messages[code]);
  }
}

const badRequest = () => new HttpError(400, "validation_error");
const missing = () => new HttpError(404, "not_found");
const unavailable = () => new HttpError(503, "unavailable");
const semanticUnavailable = () => new HttpError(503, "semantic_unavailable");
const unsupported = () => new HttpError(415, "unsupported_media_type");
const authFailure = () => new HttpError(401, "unauthenticated");
const forbidden = () => new HttpError(403, "forbidden");

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw badRequest();
  return result.data;
}

function headers(request: Request, name: string): string[] {
  return request.headersDistinct[name] ?? [];
}

function idempotencyKey(request: Request): string {
  const values = headers(request, "idempotency-key");
  if (values.length !== 1) throw badRequest();
  return parse(schemas.IdempotencyKey, values[0]);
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

export type RequestEvent = { request_id: string; route: string; status: number; duration_ms: number; error_code?: ErrorCode };
export type MemoryEmbeddingProvider = {
  identity: string;
  dimensions: number;
  embed(text: string): Promise<unknown>;
};
export type MemoryAppOptions = {
  pool: Pool;
  principals: readonly Principal[];
  cursorSecret: string;
  embedding?: MemoryEmbeddingProvider | undefined;
  accepting?: () => boolean;
  readiness?: ReadinessGate;
  pointInTimeReads?: boolean;
  historyRetentionDays?: number | undefined;
  lexicalRecallReceipts?: boolean;
  log?: (event: RequestEvent) => void;
};
export type MemoryAppCredentialOptions = Omit<MemoryAppOptions, "principals"> & {
  credentialRegistry: Pick<CredentialRegistry, "authenticate">;
};

async function embeddingFor(provider: MemoryEmbeddingProvider, text: string): Promise<number[]> {
  try {
    const vector = normalizeEmbedding(await provider.embed(text), provider.dimensions);
    if (vector) return vector;
  } catch {
    // Embedding failures are redacted at the provider boundary.
  }
  throw semanticUnavailable();
}

export function requireAuthority(value: unknown): string {
  if (typeof value !== "string" || !value) throw authFailure();
  return value;
}

export function createMemoryApp(options: MemoryAppOptions | MemoryAppCredentialOptions) {
  const app = express();
  const embedding = options.embedding;
  const { historyRetentionDays, pointInTimeReads } = options;
  if (historyRetentionDays !== undefined &&
      (pointInTimeReads !== true || !Number.isInteger(historyRetentionDays) || historyRetentionDays < 1 || historyRetentionDays > 3650)) {
    throw new Error("History retention requires point-in-time reads and a duration of 1 to 3650 days.");
  }
  if (embedding && (!/^[a-f0-9]{64}$/.test(embedding.identity) || !Number.isInteger(embedding.dimensions) ||
      embedding.dimensions < 2 || embedding.dimensions > 4096)) {
    throw new Error("Invalid embedding configuration.");
  }
  function requireEmbedding() {
    if (embedding === undefined) {
      throw semanticUnavailable();
    }
    return embedding;
  }

  const store = new MemoryStore(options.pool, options.cursorSecret, pointInTimeReads, historyRetentionDays);
  const cursors = listCursors(options.cursorSecret);
  const evidencePages = evidenceCursors(options.cursorSecret);
  const retentionPages = retentionCursors(options.cursorSecret);
  const authenticate = "credentialRegistry" in options
    ? (key: string) => options.credentialRegistry.authenticate(key)
    : staticCredentials(options.principals);

  function principal(request: Request): AuthenticatedPrincipal {
    const [authorization, ...extras] = headers(request, "authorization");
    const key = authorization?.match(/^Bearer ([A-Za-z0-9._~-]{1,512})$/i)?.[1];
    if (!key || extras.length) throw authFailure();
    const match = authenticate(key);
    if (!match) throw authFailure();
    return match;
  }

  app.disable("x-powered-by");
  app.disable("etag");
  app.enable("case sensitive routing");
  app.enable("strict routing");
  app.set("query parser", false);
  app.use((_request: Request, response: Response, next: NextFunction) => {
    const requestId = randomUUID();
    const started = performance.now();
    response.locals.requestId = requestId;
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

  for (const prefix of ["/v1/memories", "/v1/audit", "/v1/assistant"]) {
    app.use(prefix, (request: Request, response: Response, next: NextFunction) => {
      response.locals.route = prefix;
      try {
        response.locals.principal = principal(request);
        next();
      } catch (error) {
        next(error);
      }
    });
  }

  for (const operation of operations) {
    const path = operation.path.replace(/\{([a-z]+)\}/g, ":$1");
    app[operation.method](path, (request: Request, response: Response, next: NextFunction) => {
      if (request.method !== operation.method.toUpperCase()) {
        next();
        return;
      }
      response.locals.route = operation.path;
      let admitted = false;

      async function requireReady() {
        if (options.accepting?.() === false) throw unavailable();
        let ready: boolean;
        if (options.readiness) {
          ready = options.readiness.isReady();
        } else {
          ready = await databaseStatus(options.pool) === "ready";
        }
        if (!ready) throw unavailable();
        admitted = operation.id !== "ready";
      }

      async function respond() {
        const authenticated = response.locals.principal as AuthenticatedPrincipal | undefined;
        const workspaceValue = authenticated?.workspace;
        const principalId = authenticated?.id;
        if (operation.protected) {
          const role = authenticated?.role === undefined ? "admin" : authenticated.role;
          const required = operation.permission;
          if (role === "assistant_writer" || required === "assistant_writer" ||
              role === "auditor" || required === "auditor") {
            if (role !== required) throw forbidden();
          } else if (memoryRoles.indexOf(role) < memoryRoles.indexOf(required)) {
            throw forbidden();
          }
        }
        const query = queryValues(request);
        if (!("query" in operation) && Object.keys(query).length) throw badRequest();

        if (operation.id === "health" || operation.id === "ready") {
          if (operation.id === "ready") await requireReady();
          response.status(200).json({ status: "ok" });
          return;
        }
        const authority = requireAuthority(workspaceValue);
        switch (operation.id) {
          case "resolveAssistantKey": {
            const body = parse(schemas.AssistantResolveInput, await readJson(request, response));
            if (body.user_id !== authenticated?.user || body.namespace !== authenticated.namespace) throw forbidden();
            await requireReady();
            const result = await store.resolveAssistantKey({ workspace: authority, user: body.user_id }, body.namespace, body.key);
            response.status(200).json(result);
            return;
          }
          case "applyAssistantWrite": {
            const key = idempotencyKey(request);
            const body = parse(schemas.AssistantApplyInput, await readJson(request, response));
            if (body.user_id !== authenticated?.user || body.namespace !== authenticated.namespace) throw forbidden();
            await requireReady();
            const result = await store.applyAssistantWrite(() => {
              // A reload during body parsing or readiness must not reassign this request.
              const current = principal(request);
              if (current.workspace !== authority || current.id !== principalId) throw forbidden();
              return current;
            }, key, body);
            if (typeof result === "string") {
              const statuses = {
                validation_error: 400, unauthenticated: 401, forbidden: 403, not_found: 404,
                idempotency_conflict: 409, review_expired: 409, key_taken: 409, revision_conflict: 409,
                source_review_required: 409, unchanged: 409, history_hold: 409,
              };
              throw new HttpError(statuses[result], result);
            }
            response.status(200).json(result);
            return;
          }
          case "getAuditEventRange": {
            const { user_id } = parse(schemas.UserQuery, { user_id: query.user_id });
            if (user_id !== authenticated?.user) throw forbidden();
            const range = parse(schemas.AuditEventRangeQuery, query);
            await requireReady();
            const events = await readAuditEventRange(options.pool, { workspace: authority, user: user_id }, range);
            if (!events) throw missing();
            response.status(200).json(events);
            return;
          }
          case "getAuditEventHeader": {
            const { user_id } = parse(schemas.UserQuery, query);
            if (user_id !== authenticated?.user) throw forbidden();
            const { sequence } = parse(schemas.AuditSequencePath, request.params);
            await requireReady();
            const event = await readAuditEventHeader(options.pool, { workspace: authority, user: user_id }, sequence);
            if (!event) throw missing();
            response.status(200).json(event);
            return;
          }
          case "addMemory": {
            const key = idempotencyKey(request);
            const body = parse(schemas.Add, await readJson(request, response));
            await requireReady();
            const result = await store.add(
              { workspace: authority, user: body.user_id }, requireAuthority(principalId), key, body,
            );
            if (!result) throw new HttpError(409, "idempotency_conflict");
            if (result === "evidence_revoked") throw new HttpError(409, result);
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
            const scope = { workspace: authority, user: body.user_id };
            const limit = body.limit ?? limits.defaultPage;
            const mode = body.mode ?? "lexical";
            let items;
            if (mode === "semantic") {
              const provider = requireEmbedding();
              items = await store.semanticSearch(scope, provider.identity, await embeddingFor(provider, body.query), limit, body);
              if (items === "capacity") throw new HttpError(409, "semantic_scope_too_large");
              if (items === "dimensions") throw semanticUnavailable();
            } else if (options.lexicalRecallReceipts === true) {
              const requestId = response.locals.requestId as string;
              const authenticatedId = requireAuthority(principalId);
              try {
                items = await store.searchWithRecallReceipt(scope, body.query, limit, body, authenticatedId, requestId);
              } catch (error) {
                if (options.readiness && databaseOperationAvailability(error) === "invalidate") {
                  options.readiness.invalidate();
                }
                throw unavailable();
              }
            } else {
              items = await store.search(scope, body.query, limit, body);
            }
            response.status(200).json({
              items,
              ...(body.explain === true ? { explanation: {
                mode, matched_on: mode === "semantic" ? "live_embedding" : "live_text",
                source_filter_applied: body.source_ref !== undefined,
              } } : {}),
            });
            return;
          }
          case "indexMemory": {
            const { id } = parse(schemas.IdPath, request.params);
            const body = parse(schemas.SemanticIndexInput, await readJson(request, response));
            await requireReady();
            const provider = requireEmbedding();
            const scope = { workspace: authority, user: body.user_id };
            const current = await store.get(scope, id);
            if (!current) throw missing();
            if (current.revision !== body.if_revision.toLowerCase()) throw new HttpError(409, "revision_conflict");
            const vector = await embeddingFor(provider, current.text);
            const indexed = await store.indexMemory(
              scope, requireAuthority(principalId), id, body.if_revision, provider.identity, vector,
            );
            if (!indexed) throw missing();
            if (indexed === "conflict") throw new HttpError(409, "revision_conflict");
            response.status(200).json(indexed);
            return;
          }
          case "semanticIndexCoverage": {
            const { user_id } = parse(schemas.UserQuery, query);
            await requireReady();
            const { identity } = requireEmbedding();
            response.json(await store.semanticIndexCoverage({ workspace: authority, user: user_id }, identity));
            return;
          }
          case "filteredSemanticIndexCoverage": {
            const body = parse(schemas.FilteredSemanticIndexCoverageInput, await readJson(request, response));
            await requireReady();
            const { identity } = requireEmbedding();
            response.json(await store.filteredSemanticIndexCoverage({ workspace: authority, user: body.user_id }, identity, body));
            return;
          }
          case "discoverConsolidationCandidates": {
            const { user_id } = parse(schemas.UserQuery, query);
            await requireReady();
            response.json(await store.discoverConsolidationCandidates({ workspace: authority, user: user_id }));
            return;
          }
          case "previewConsolidation": {
            const body = parse(schemas.ConsolidationPreviewInput, await readJson(request, response));
            await requireReady();
            const result = await store.previewConsolidation(
              { workspace: authority, user: body.user_id }, body.keep_id, body.remove_id,
            );
            if (!result) throw missing();
            if (result === "conflict") throw new HttpError(409, "consolidation_conflict");
            response.status(200).json(result);
            return;
          }
          case "decideConsolidation": {
            const body = parse(schemas.ConsolidationDecisionInput, await readJson(request, response));
            await requireReady();
            const result = await store.decideConsolidation(
              { workspace: authority, user: body.user_id }, requireAuthority(principalId), body,
            );
            if (!result) throw missing();
            if (typeof result === "string") throw new HttpError(409, result);
            response.status(200).json(result);
            return;
          }
          case "applyRetention": {
            const body = parse(schemas.RetentionApplyInput, await readJson(request, response));
            await requireReady();
            const result = await store.applyRetention(
              { workspace: authority, user: body.user_id }, requireAuthority(principalId), body,
            );
            if (!result) throw missing();
            if (typeof result === "string") throw new HttpError(409, result);
            response.status(200).json(result);
            return;
          }
          case "pruneHistory": {
            const key = idempotencyKey(request);
            const { user_id } = parse(schemas.HistoryPruneInput, await readJson(request, response));
            await requireReady();
            const result = await store.pruneHistory(
              { workspace: authority, user: user_id }, requireAuthority(principalId), key,
            );
            if (result === "history_hold") throw new HttpError(409, result);
            response.status(200).json(result);
            return;
          }
          case "setHistoryHold": {
            const key = idempotencyKey(request);
            const { user_id, held } = parse(schemas.HistoryHoldInput, await readJson(request, response));
            await requireReady();
            const result = await store.setHistoryHold(
              { workspace: authority, user: user_id }, requireAuthority(principalId), key, held,
            );
            if (typeof result === "string") throw new HttpError(409, result);
            response.status(200).json(result);
            return;
          }
          case "lookupEvidence": {
            const { user_id, evidence_ref, limit, cursor } =
              parse(schemas.EvidenceLookupInput, await readJson(request, response));
            const scope = { workspace: authority, user: user_id };
            const binding = { scope, evidenceRef: evidence_ref };
            const after = cursor === undefined ? undefined : evidencePages.decode(binding, cursor);
            if (cursor !== undefined && !after) throw new HttpError(400, "invalid_cursor");
            await requireReady();
            const scanLimit = limit ?? limits.defaultPage;
            const { items, next } = await store.lookupEvidence(scope, evidence_ref, scanLimit, after);
            response.status(200).json({ items, next_cursor: next ? evidencePages.encode(binding, next) : null });
            return;
          }
          case "previewEvidenceWithdrawal": {
            const body = parse(schemas.EvidenceWithdrawalPreviewInput, await readJson(request, response));
            await requireReady();
            const result = await store.previewEvidenceWithdrawal({ workspace: authority, user: body.user_id }, body.evidence_ref);
            if (typeof result === "string") throw new HttpError(409, result);
            response.status(200).json(result);
            return;
          }
          case "applyEvidenceWithdrawal": {
            const body = parse(schemas.EvidenceWithdrawalApplyInput, await readJson(request, response));
            await requireReady();
            const result = await store.applyEvidenceWithdrawal(
              { workspace: authority, user: body.user_id }, requireAuthority(principalId), body,
            );
            if (typeof result === "string") throw new HttpError(409, result);
            response.status(200).json(result);
            return;
          }
          case "refreshProfile": {
            const { user_id: user, keys } = parse(schemas.RefreshProfileInput, await readJson(request, response));
            await requireReady();
            const profile = await store.refreshProfile({ workspace: authority, user }, keys);
            response.status(200).json(profile);
            return;
          }
          case "previewRetention": {
            const body = parse(schemas.RetentionPreviewInput, await readJson(request, response));
            const scope = { workspace: authority, user: body.user_id };
            const binding = { scope, selector: body };
            let after;
            if (typeof body.cursor === "string") {
              after = retentionPages.decode(binding, body.cursor);
              if (!after) throw new HttpError(400, "invalid_cursor");
            }
            await requireReady();
            const preview = await store.previewRetention(scope, body, after);
            if (body.cursor !== undefined) {
              const last = preview.items.at(-1);
              preview.next_cursor = preview.has_more && last ? retentionPages.encode(binding, last) : null;
            }
            response.status(200).json(preview);
            return;
          }
          case "getPreviousMemory":
          case "getMemoryHistory": {
            const { user_id: user } = parse(schemas.UserQuery, query);
            const { id } = parse(schemas.IdPath, request.params);
            await requireReady();
            const scope = { workspace: authority, user };
            const result = operation.id === "getMemoryHistory"
              ? await store.history(scope, id)
              : await store.previous(scope, id);
            if (!result) throw missing();
            response.status(200).json(result);
            return;
          }
          case "getMemory": {
            const { user_id: user, as_of: at } = parse(schemas.GetMemoryQuery, query);
            const { id } = parse(schemas.IdPath, request.params);
            if (at !== undefined && !options.pointInTimeReads) throw badRequest();
            await requireReady();
            const scope = { workspace: authority, user };
            const result = at === undefined ? await store.get(scope, id) : await store.getAsOf(scope, id, at);
            if (!result) throw missing();
            response.status(200).json(result);
            return;
          }
          case "eraseMemory": {
            const { id } = parse(schemas.IdPath, request.params);
            const key = idempotencyKey(request);
            const { user_id, if_revision } = parse(schemas.MemoryEraseInput, await readJson(request, response));
            await requireReady();
            const result = await store.erase({ workspace: authority, user: user_id }, requireAuthority(principalId),
              id, if_revision, key);
            if (typeof result === "string") throw new HttpError(409, result);
            if (!result) throw missing();
            response.status(204).end();
            return;
          }
          case "deleteMemory": {
            const { user_id: user } = parse(schemas.UserQuery, query);
            const { id } = parse(schemas.IdPath, request.params);
            await requireReady();
            const result = await store.delete({ workspace: authority, user }, requireAuthority(principalId), id);
            if (typeof result === "string") throw new HttpError(409, result);
            if (!result) throw missing();
            response.status(204).end();
            return;
          }
          case "patchMemory": {
            const { user_id: user } = parse(schemas.UserQuery, query);
            const { id } = parse(schemas.IdPath, request.params);
            const patch = parse(schemas.Patch, await readJson(request, response));
            await requireReady();
            const result = await store.patch({ workspace: authority, user }, requireAuthority(principalId), id, patch);
            if (result === "conflict") throw new HttpError(409, "revision_conflict");
            if (result === "evidence_revoked") throw new HttpError(409, result);
            if (!result) throw missing();
            response.status(200).json(result);
          }
        }
      }
      void respond().catch((error: unknown) => {
        if (admitted && options.readiness) {
          const availability = databaseOperationAvailability(error);
          if (availability === "invalidate") options.readiness.invalidate();
          if (availability) {
            next(unavailable());
            return;
          }
        }
        next(error);
      });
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
