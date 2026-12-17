import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from "react";
import { createHostMemoryClient, MemoryApiError, type JsonObject, type Memory, type MetadataEquals, type PreviousResult } from "@lucidllm/memory/browser";
import { MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidllm/memory-react";
import { Assistant, sendApproval, type Approval, type ApprovalResult } from "./assistant.js";
import { focusControl } from "./focus.js";

type Alias = "Mira" | "Riley";
type Session = { alias: Alias; userId: string; csrf: string; generation: string; assistant?: boolean; preference?: boolean; preferenceReview?: boolean; preferenceDeletePreview?: boolean; preferenceDeleteReview?: boolean; preferenceConfirm?: boolean };
type Notice = { message: string; requestId?: string };
type Intent = { text: string; metadata: string; sourceRef: string; key: string };
type ApprovedMemory = { id: string; revision: string };
type ContextMemory = Pick<Memory, "id" | "text">;
const contextLimit = 3;

async function sessionRequest(method: "GET" | "POST" | "DELETE", options: { alias?: Alias; csrf?: string; signal: AbortSignal }) {
  const headers = new Headers();
  if (options.alias) headers.set("Content-Type", "application/json");
  if (options.csrf) headers.set("X-Memory-CSRF", options.csrf);
  const reply = await fetch("/api/demo/session", {
    method, credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store", headers,
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(8_000)]),
    ...(options.alias ? { body: JSON.stringify({ alias: options.alias }) } : {}),
  });
  if (reply.status === 204 || (method === "DELETE" && reply.status === 401)) return null;
  if (reply.status !== 200) throw new Error("The host could not change the demo session.");
  const result = await reply.json() as { session: Session | null };
  const session = result.session;
  if (session === null) return null;
  if (!session || !["Mira", "Riley"].includes(session.alias) || typeof session.userId !== "string" ||
      typeof session.generation !== "string" || !/^[a-f0-9]{64}$/.test(session.csrf)) {
    throw new Error("The host returned an invalid session.");
  }
  return session;
}

export function failure(error: unknown, action: "read" | "write"): Notice {
  if (!(error instanceof MemoryApiError)) return { message: "The demo could not complete this action." };
  let message: string;
  if (error.code === "not_found") message = "This record is unavailable for the current session.";
  else if (error.code === "validation_error" || error.kind === "validation") message = "Check the memory text, source reference and metadata.";
  else if (error.code === "revision_conflict") message = "This memory changed. Review the latest text before saving your draft.";
  else if (error.code === "idempotency_conflict") message = "This save key belongs to a different draft.";
  else if (action === "write") message = "The write could not be confirmed. Recall the record before retrying.";
  else message = "Memory is unavailable. Retry this read when the service is ready.";
  return { message, ...(error.requestId ? { requestId: error.requestId } : {}) };
}

export function memoryFailureCode(error: unknown) {
  return error instanceof MemoryApiError ? error.code : undefined;
}

export function whenActive(signal: AbortSignal, apply: () => void) {
  if (!signal.aborted) apply();
}

function abortSessionWork(controller: AbortController | undefined) {
  controller?.abort();
}

export function whenRevisionChanges(previous: string | undefined, received: string | undefined, apply: () => void) {
  if (previous !== received) apply();
}

function NoticeBox({ notice }: { notice: Notice }) {
  return <div className="notice" role="alert"><p>{notice.message}</p>
    {notice.requestId && <p className="correlation">Request {notice.requestId}</p>}</div>;
}

export function App() {
  const [session, setSession] = useState<Session | null>();
  const [pending, setPending] = useState(false);
  const [writePending, setWritePending] = useState(false);
  const [issue, setIssue] = useState<Notice>();
  const [refreshSession, setRefreshSession] = useState(0);
  const sessionWork = useRef<AbortController>();
  useEffect(() => {
    const controller = new AbortController();
    abortSessionWork(sessionWork.current);
    sessionWork.current = controller;
    void sessionRequest("GET", { signal: controller.signal }).then((value) => {
      whenActive(controller.signal, () => setSession(value));
    }).catch(() => {
      whenActive(controller.signal, () => {
        setSession(null);
        setIssue({ message: "The application host is unavailable." });
      });
    });
    return () => controller.abort();
  }, [refreshSession]);
  useEffect(() => () => abortSessionWork(sessionWork.current), []);

  const csrf = session?.csrf;
  const client = useMemo(() => createHostMemoryClient({ basePath: "/api/memory", csrfToken: () => csrf }), [csrf]);
  async function choose(alias?: Alias) {
    if (writePending) return;
    abortSessionWork(sessionWork.current);
    const controller = new AbortController();
    sessionWork.current = controller;
    setPending(true);
    setIssue(undefined);
    try {
      const next = await sessionRequest(alias ? "POST" : "DELETE", {
        signal: controller.signal, ...(alias ? { alias } : {}), ...(csrf ? { csrf } : {}),
      });
      whenActive(controller.signal, () => setSession(next));
    } catch {
      whenActive(controller.signal, () => setIssue({ message: "The session could not change. Refresh it before trying again." }));
    } finally {
      whenActive(controller.signal, () => setPending(false));
    }
  }
  function expire() {
    abortSessionWork(sessionWork.current);
    setWritePending(false);
    setPending(false);
    setSession(null);
    setIssue({ message: "Your demo session ended. Select an identity to continue." });
  }

  return <>
    <header className="top">
      <div className="top-inner">
        <div className="brand"><span aria-hidden="true" className="brand-mark">M</span><div><strong>LucidLLM Memory</strong><span>by Lucid Nodes</span></div></div>
        {session && <span className="identity">Signed in as <strong>{session.alias}</strong></span>}
      </div>
    </header>
    <main className="wrap">
      <div className="intro"><h1>LucidLLM Memory dashboard</h1><p>Save and recall facts for a local demo identity.</p></div>
      {issue && <div className="session-issue"><NoticeBox notice={issue} />
        <button className="quiet" disabled={pending} onClick={() => { setIssue(undefined); setRefreshSession((value) => value + 1); }}>Refresh session</button></div>}
      {session === undefined ? <p role="status">Checking your session…</p> :
        <section className={session ? "session-bar" : "panel launch"} aria-label="Demo identity">
          {!session && <><h2>Select a demo identity</h2><p>Mira and Riley have separate memory scopes.</p></>}
          <div className="actions">
            {(["Mira", "Riley"] as const).map((alias) => <button key={alias} type="button"
              className={session ? "quiet" : "primary"} disabled={pending || writePending || alias === session?.alias}
              onClick={() => void choose(alias)}>{session ? `Switch to ${alias}` : `Sign in as ${alias}`}</button>)}
            {session && <button type="button" className="quiet" disabled={pending || writePending} onClick={() => void choose()}>Sign out</button>}
          </div>
        </section>}
      {pending && <p role="status">Changing identity…</p>}
      {writePending && <p role="status">Waiting for the write to finish…</p>}
      {session && !pending && <MemoryProvider client={client} sessionKey={session.generation}>
        <Workspace key={session.generation} userId={session.userId} onExpired={expire} onWritePending={setWritePending}
          assistantCsrf={session.assistant === true ? session.csrf : undefined}
          preference={session.preference === true} preferenceReview={session.preferenceReview === true}
          preferenceDeletePreview={session.preferenceDeletePreview === true} preferenceDeleteReview={session.preferenceDeleteReview === true}
          preferenceConfirm={session.preferenceConfirm === true} />
      </MemoryProvider>}
    </main>
  </>;
}

function SearchResults({ userId, term, sourceRef, createdFrom, metadataEquals, explain, open, onExpired }: {
  userId: string; term: string; sourceRef?: string; createdFrom?: string; metadataEquals?: MetadataEquals; explain: boolean; open: (id: string) => void; onExpired: () => void;
}) {
  const state = useMemorySearch({ userId, query: term, explain,
    ...(sourceRef === undefined ? {} : { sourceRef }), ...(createdFrom === undefined ? {} : { createdFrom }),
    ...(metadataEquals === undefined ? {} : { metadataEquals }),
  });
  useEffect(() => {
    if (state.status === "error" && state.error.code === "session_required") onExpired();
  }, [state.status, state.status === "error" ? state.error : undefined, onExpired]);
  if (state.status === "loading") return <p role="status">Searching…</p>;
  if (state.status === "error") return <NoticeBox notice={failure(state.error, "read")} />;
  if (state.status === "empty" || state.status === "success") return <>
    {state.explanation && <p className="keyline" role="note" aria-label="Search explanation">
      Lexical search checks live memory text.{state.explanation.sourceFilterApplied && " Exact source filter applied."}
    </p>}
    {state.status === "empty" ? <p className="empty">No matching memories.</p> :
      <ul className="records">{state.items.map((item) =>
        <li key={item.id}><button className="record" type="button" onClick={() => open(item.id)}>{item.text}</button></li>)}</ul>}
  </>;
  return null;
}

function Workspace({ userId, onExpired, onWritePending, assistantCsrf, preference, preferenceReview, preferenceDeletePreview, preferenceDeleteReview, preferenceConfirm }: {
  assistantCsrf: string | undefined; preference: boolean; preferenceReview: boolean; preferenceDeletePreview: boolean; preferenceDeleteReview: boolean; preferenceConfirm: boolean;
  userId: string; onExpired: () => void; onWritePending: (pending: boolean) => void;
}) {
  const client = useMemoryClient();
  const [items, setItems] = useState<Memory[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listNotice, setListNotice] = useState<Notice>();
  const [revision, setRevision] = useState(0);
  // Recovery belongs to the session, even when refreshing memories remounts the assistant.
  const [approvalResult, setApprovalResult] = useState<ApprovalResult>();
  const [query, setQuery] = useState("");
  const [searchSource, setSearchSource] = useState("");
  const [searchDate, setSearchDate] = useState("");
  const [filterMetadata, setFilterMetadata] = useState(false);
  const [metadataKey, setMetadataKey] = useState("");
  const [metadataValue, setMetadataValue] = useState("");
  const [metadataLineBreak, setMetadataLineBreak] = useState(false);
  const [explainSearch, setExplainSearch] = useState(false);
  const [search, setSearch] = useState({ term: "", source: "", date: "", metadata: null as MetadataEquals | null, explain: false, attempt: 0 });
  const [draft, setDraft] = useState("");
  const [metadata, setMetadata] = useState("");
  const [sourceRef, setSourceRef] = useState("");
  const [detail, setDetail] = useState<Memory>();
  const [edit, setEdit] = useState("");
  const [retainPrevious, setRetainPrevious] = useState(false);
  const [history, setHistory] = useState<PreviousResult>();
  const [staleEdit, setStaleEdit] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [selected, setSelected] = useState<ApprovedMemory[]>([]);
  const [contextPreview, setContextPreview] = useState<ContextMemory[]>();
  const [contextNotice, setContextNotice] = useState<Notice>();
  const [assembling, setAssembling] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController>();
  const editField = useRef<HTMLTextAreaElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const detailPanel = useRef<HTMLElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const intent = useRef<Intent>();
  const expire = useRef(onExpired);
  expire.current = onExpired;

  useEffect(() => {
    const controller = new AbortController();
    setListLoading(true);
    setListNotice(undefined);
    void client.list({ userId }, { signal: controller.signal }).then((page) => {
      whenActive(controller.signal, () => setItems(page.items));
    }).catch((error: unknown) => {
      whenActive(controller.signal, () => {
        if (memoryFailureCode(error) === "session_required") expire.current();
        else setListNotice(failure(error, "read"));
      });
    }).finally(() => {
      whenActive(controller.signal, () => setListLoading(false));
    });
    return () => controller.abort();
  }, [client, userId, revision]);
  useEffect(() => () => active.current?.abort(), []);
  useLayoutEffect(() => { focusControl(keepButton.current); }, [confirm]);

  async function run<T>(action: "read" | "write", work: (signal: AbortSignal) => Promise<T>, complete: (value: T) => void) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    if (action === "write") onWritePending(true);
    setNotice(undefined);
    setFeedback("");
    try {
      const result = await work(controller.signal);
      whenActive(controller.signal, () => complete(result));
    } catch (error) {
      whenActive(controller.signal, () => {
        const code = memoryFailureCode(error);
        if (code === "session_required") onExpired();
        else {
          if (code === "revision_conflict") setStaleEdit(true);
          setNotice(failure(error, action));
        }
      });
    } finally {
      active.current = undefined;
      whenActive(controller.signal, () => {
        setBusy(false);
        if (action === "write") onWritePending(false);
      });
    }
  }

  function reload() { setRevision((value) => value + 1); }

  function approve(approval: Approval, retry: boolean) {
    void run("write", (signal) => {
      setApprovalResult({ state: "sending" });
      return sendApproval(assistantCsrf!, approval, retry, signal);
    }, (result) => {
      if (result.state === "expired") return onExpired();
      setApprovalResult(result);
      if (approval.target) {
        unselect(approval.target.id);
        markEditorStale(approval.target.id);
      }
      setItems([]);
      reload();
    });
  }

  function retryList() {
    focusControl(refreshButton.current);
    reload();
  }

  function clearContextPreview() {
    setContextPreview(undefined);
    setContextNotice(undefined);
  }

  function unselect(id: string) {
    if (!selected.some((item) => item.id === id)) return;
    setSelected((records) => records.filter((item) => item.id !== id));
    clearContextPreview();
  }

  function markEditorStale(id: string) {
    if (detail?.id !== id) return;
    setStaleEdit(true);
    setHistory(undefined);
  }

  async function readCurrent<T>(id: string, signal: AbortSignal, read: () => Promise<T>) {
    try {
      return await read();
    } catch (error) {
      if (!signal.aborted && memoryFailureCode(error) === "not_found") {
        unselect(id);
        markEditorStale(id);
      }
      throw error;
    }
  }

  async function readDetail(id: string, signal: AbortSignal) {
    const record = await readCurrent(id, signal, () => client.get({ userId, id }, { signal }));
    if (!signal.aborted && selected.some((item) => item.id === id && item.revision !== record.revision)) unselect(id);
    return record;
  }

  function select(record: Memory) {
    if (active.current || !record.revision) return;
    const { id, revision } = record;
    setSelected((records) => records.length < contextLimit && !records.some((item) => item.id === id)
      ? [...records, { id, revision }] : records);
    clearContextPreview();
  }

  function assembleContext() {
    if (active.current || selected.length === 0) return;
    clearContextPreview();
    setAssembling(true);
    void run("read", async (signal) => {
      try {
        return await Promise.all(selected.map(async ({ id, revision }) => {
          try {
            return { id, revision, record: await client.get({ userId, id }, { signal }) };
          } catch (error) {
            return { id, revision, error };
          }
        }));
      } finally {
        whenActive(signal, () => setAssembling(false));
      }
    }, (checks) => {
      const records: ContextMemory[] = [];
      let failure: { error: unknown } | undefined;
      for (const check of checks) {
        if ("error" in check) {
          const code = memoryFailureCode(check.error);
          if (code === "not_found") markEditorStale(check.id);
          else if (!failure || code === "session_required") failure = { error: check.error };
        } else if (check.record.id === check.id) {
          if (check.record.revision === check.revision) records.push({ id: check.id, text: check.record.text });
          else whenRevisionChanges(detail?.revision, check.record.revision, () => markEditorStale(check.id));
        }
      }
      if (failure) throw failure.error;
      if (records.length === selected.length) setContextPreview(records);
      else setContextNotice({ message: "A selection changed or is unavailable. Remove it or review and select it again." });
    });
  }

  function inspect(id: string) {
    if (detail?.id === id) {
      if (staleEdit) {
        reviewLatest(detail);
        return;
      }
      if (edit !== detail.text) return;
    }
    void run("read", (signal) => readDetail(id, signal), (record) => {
      setDetail(record);
      setEdit(record.text);
      setRetainPrevious(false);
      setHistory(undefined);
      setStaleEdit(false);
      setConfirm(false);
    });
  }

  function save(event: FormEvent) {
    event.preventDefault();
    let attributes: JsonObject | undefined;
    try {
      if (!draft.trim()) throw new Error();
      if (metadata.trim()) {
        const value = JSON.parse(metadata) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        attributes = value as JsonObject;
      }
    } catch {
      setNotice({ message: "Enter memory text and a JSON object for optional metadata." });
      return;
    }
    if (!intent.current || intent.current.text !== draft || intent.current.metadata !== metadata || intent.current.sourceRef !== sourceRef) {
      intent.current = { text: draft, metadata, sourceRef, key: crypto.randomUUID() };
    }
    const idempotencyKey = intent.current.key;
    void run("write", async (signal) => {
      const receipt = await client.add({ userId, text: draft,
        ...(attributes === undefined ? {} : { metadata: attributes }),
        ...(sourceRef === "" ? {} : { sourceRef }) }, { signal, idempotencyKey });
      return readDetail(receipt.id, signal);
    }, (record) => {
      setDraft("");
      setMetadata("");
      setSourceRef("");
      intent.current = undefined;
      setDetail(record);
      setEdit(record.text);
      setRetainPrevious(false);
      setHistory(undefined);
      setStaleEdit(false);
      setConfirm(false);
      setFeedback("Memory saved.");
      reload();
    });
  }

  function update(event: FormEvent) {
    event.preventDefault();
    if (!detail?.revision || staleEdit || active.current) return;
    const { id, revision } = detail;
    unselect(id);
    setHistory(undefined);
    void run("write", (signal) => client.update({ userId, id, patch: {
      text: edit, ifRevision: revision, ...(retainPrevious ? { retainPrevious: true } : {}),
    } }, { signal }), (record) => {
      setDetail(record);
      setRetainPrevious(false);
      setFeedback("Memory updated.");
      reload();
    });
  }

  function reviewLatest(detail: Memory) {
    const { id, revision } = detail;
    void run("read", (signal) => readDetail(id, signal), (record) => {
      whenRevisionChanges(revision, record.revision, () => setRetainPrevious(false));
      setDetail(record);
      setStaleEdit(false);
      setHistory(undefined);
      setFeedback("Latest memory loaded. Your edit draft is intact.");
      reload();
    });
  }

  function showPrevious() {
    if (active.current || !detail?.revision || staleEdit || !client.previous) return;
    const { id, revision } = detail;
    const previous = client.previous.bind(client);
    setHistory(undefined);
    void run("read", (signal) => readCurrent(id, signal, () => previous({ userId, id }, { signal })), (result) => {
      if (result.currentRevision !== revision) {
        refuseChangedHistory(id);
        return;
      }
      setHistory(result);
    });
  }

  function refuseChangedHistory(id: string) {
    unselect(id);
    markEditorStale(id);
    setNotice({ message: "This memory changed. Review the latest text before using its previous version." });
  }

  const displayedPrevious = detail?.revision && history?.currentRevision === detail.revision ? history.previous : undefined;
  const canUsePreviousText = !!displayedPrevious && !!detail && !busy && !staleEdit && !confirm &&
    edit === detail.text && displayedPrevious.text !== detail.text;

  function usePreviousText() {
    if (!canUsePreviousText || active.current || !detail?.revision || !displayedPrevious || !client.previous) return;
    const { id, revision } = detail;
    const previous = client.previous.bind(client);
    focusControl(editField.current);
    setHistory(undefined);
    void run("read", (signal) => readCurrent(id, signal, () => previous({ userId, id }, { signal })), (result) => {
      if (result.currentRevision !== revision) {
        refuseChangedHistory(id);
        return;
      }
      if (result.previous?.revision !== displayedPrevious.revision || result.previous.text !== displayedPrevious.text) {
        setNotice({ message: "The previous version is no longer available. Show it again before using its text." });
        return;
      }
      setHistory(result);
      setEdit(result.previous.text);
      setRetainPrevious(false);
      setFeedback("Previous text is in your draft. Save changes to update the memory.");
    });
  }

  function keepMemory() {
    if (active.current) return;
    focusControl(deleteButton.current);
    setConfirm(false);
  }

  function remove() {
    if (!detail || active.current) return;
    const id = detail.id;
    unselect(id);
    void run("write", (signal) => client.delete({ userId, id }, { signal }), () => {
      focusControl(refreshButton.current, detailPanel.current);
      setDetail(undefined);
      setHistory(undefined);
      setRetainPrevious(false);
      setStaleEdit(false);
      setConfirm(false);
      setFeedback("Memory deleted.");
      reload();
    });
  }

  function rejectMetadataLineBreak(event: ClipboardEvent<HTMLInputElement> | DragEvent<HTMLInputElement>) {
    const transfer = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    if (/[\r\n]/.test(transfer.getData("text/plain"))) {
      event.preventDefault();
      setMetadataLineBreak(true);
    }
  }

  const detailSelected = selected.some((item) => item.id === detail?.id);

  return <>
    {feedback && <p className="feedback" role="status">{feedback}</p>}
    {notice && <NoticeBox notice={notice} />}
    {assistantCsrf && <Assistant key={revision} csrf={assistantCsrf} onExpired={onExpired}
      preference={preference} preferenceReview={preferenceReview} preferenceDeletePreview={preferenceDeletePreview} preferenceDeleteReview={preferenceDeleteReview}
      confirmation={{ enabled: preferenceConfirm, busy, result: approvalResult, approve, clear: () => setApprovalResult(undefined) }} />}
    <div className="grid">
      <div className="stack">
        <section className="panel" aria-labelledby="recall">
          <h2 id="recall">Recall memories</h2>
          <form className="search" onSubmit={(event) => {
            event.preventDefault();
            if (filterMetadata && metadataLineBreak) return;
            setSearch((prior) => ({
              term: query.trim(), source: searchSource, date: searchDate,
              metadata: filterMetadata ? { key: metadataKey, value: metadataValue } : null,
              explain: explainSearch, attempt: prior.attempt + 1,
            }));
          }}>
            <label htmlFor="query">Search text</label>
            <input id="query" value={query} onChange={(event) => setQuery(event.target.value)} />
            <label htmlFor="search-source">Search source reference (optional)</label>
            <div className="inline">
              <input id="search-source" value={searchSource} onChange={(event) => setSearchSource(event.target.value)} />
              <button className="primary" type="submit" disabled={filterMetadata && metadataLineBreak}>Search</button>
            </div>
            <label htmlFor="search-date">Created on or after (UTC, optional)</label>
            <input id="search-date" type="date" min="0001-01-01" max="9999-12-31" value={searchDate}
              onChange={(event) => setSearchDate(event.target.value)} />
            <label className="checkbox"><input type="checkbox" checked={filterMetadata}
              onChange={(event) => { setFilterMetadata(event.target.checked); setMetadataLineBreak(false); }} />Match metadata text</label>
            {filterMetadata && <>
              <label htmlFor="metadata-key">Metadata key</label>
              <input id="metadata-key" required value={metadataKey} onPaste={rejectMetadataLineBreak}
                onDrop={rejectMetadataLineBreak} onChange={(event) => { setMetadataKey(event.target.value); setMetadataLineBreak(false); }} />
              <label htmlFor="metadata-value">Metadata value (empty matches an empty string)</label>
              <input id="metadata-value" value={metadataValue} onPaste={rejectMetadataLineBreak}
                onDrop={rejectMetadataLineBreak} onChange={(event) => { setMetadataValue(event.target.value); setMetadataLineBreak(false); }} />
              {metadataLineBreak && <p role="alert">Enter the metadata key and value on a single line.</p>}
            </>}
            <label className="checkbox"><input type="checkbox" checked={explainSearch}
              onChange={(event) => setExplainSearch(event.target.checked)} />Explain matches</label>
          </form>
          {search.term && search.source && <p className="keyline">Source filter: {search.source}</p>}
          {search.term && search.date && <p className="keyline">Creation filter: {search.date} UTC</p>}
          {search.term && search.metadata && <p className="keyline">Metadata filter submitted</p>}
          {search.term && <SearchResults key={`${search.attempt}:${revision}`} userId={userId} term={search.term}
            explain={search.explain} {...(search.source === "" ? {} : { sourceRef: search.source })}
            {...(search.date === "" ? {} : { createdFrom: `${search.date}T00:00:00.000Z` })}
            {...(search.metadata === null ? {} : { metadataEquals: search.metadata })} open={inspect} onExpired={onExpired} />}
        </section>
        <section className="panel" aria-labelledby="stored">
          <div className="section-row"><h2 id="stored">Stored memories</h2><button ref={refreshButton} className="quiet" onClick={reload}>Refresh memories</button></div>
          {listLoading && <p role="status">Loading stored memories…</p>}
          {listNotice && <><NoticeBox notice={listNotice} /><button className="quiet" onClick={retryList}>Retry reading memories</button></>}
          {!listLoading && !listNotice && items.length === 0 && <p className="empty">No stored memories yet.</p>}
          <ul className="records">{items.map((item) => <li key={item.id}>
            <button className="record" onClick={() => inspect(item.id)}>{item.text}</button></li>)}</ul>
        </section>
        {detail && <section ref={detailPanel} className="panel" aria-labelledby="details">
          <h2 id="details">Memory details</h2>
          <p className="record-text">{detail.text}</p><p className="keyline">Record ID <code>{detail.id}</code></p>
          {detail.sourceRef !== undefined && <p className="keyline">Source reference at creation <code>{detail.sourceRef}</code></p>}
          {Object.keys(detail.metadata).length > 0 && <pre aria-label="Stored metadata">{JSON.stringify(detail.metadata, null, 2)}</pre>}
          <label className="checkbox"><input type="checkbox" checked={detailSelected}
            disabled={busy || !detail.revision || (!detailSelected && (staleEdit || selected.length >= contextLimit))}
            onChange={(event) => event.target.checked ? select(detail) : unselect(detail.id)} />
            Include in context</label>
          <form onSubmit={update} className="edit">
            <label htmlFor="edit-text">Edit memory text</label>
            <textarea id="edit-text" ref={editField} readOnly={busy} value={edit} required onChange={(event) => setEdit(event.target.value)} />
            <label className="checkbox"><input type="checkbox" checked={retainPrevious} disabled={busy || !detail.revision}
              onChange={(event) => setRetainPrevious(event.target.checked)} />Keep the current text and metadata as the previous version</label>
            {!detail.revision && <p>Editing requires a service that returns revision tokens.</p>}
            <div className="actions"><button type="submit" className="primary" disabled={busy || staleEdit || !detail.revision}>Save changes</button>
              {staleEdit && <button type="button" className="quiet" disabled={busy} onClick={() => reviewLatest(detail)}>Review latest</button>}
              <button ref={deleteButton} type="button" className="quiet danger" disabled={busy} aria-expanded={confirm}
                onClick={() => setConfirm(true)}>Delete memory</button></div>
          </form>
          <button type="button" className="quiet" disabled={!detail.revision || !client.previous} aria-disabled={busy || staleEdit}
            onClick={showPrevious}>Show previous version</button>
          {history && <section aria-label="Previous version">
            <h3>Previous version</h3>
            {history.previous === null ? <p>No previous version retained.</p> : <>
              <p className="previous-text">{history.previous.text}</p>
              <p>Last updated <time dateTime={history.previous.updatedAt}>{history.previous.updatedAt}</time></p>
              {Object.keys(history.previous.metadata).length > 0 &&
                <pre aria-label="Previous metadata">{JSON.stringify(history.previous.metadata, null, 2)}</pre>}
              {displayedPrevious && displayedPrevious.text !== detail.text && <>
                <button type="button" className="quiet" disabled={!canUsePreviousText} onClick={usePreviousText}>
                  Use previous text in draft
                </button>
                {edit !== detail.text && edit !== displayedPrevious.text &&
                  <p>Save your draft or match the saved text before using previous text.</p>}
              </>}
            </>}
          </section>}
          {confirm && <div className="confirm" role="group" aria-label="Confirm deletion">
            <p>Delete this memory from the current scope?</p>
            <div className="actions">
              <button ref={keepButton} type="button" className="quiet" aria-disabled={busy} onClick={keepMemory}>Keep memory</button>
              <button type="button" className="danger action" aria-disabled={busy} onClick={remove}>Confirm deletion</button>
            </div>
          </div>}
        </section>}
      </div>
      <div className="stack">
        <section className="panel remember" aria-labelledby="remember">
          <h2 id="remember">Remember a fact</h2>
          <form onSubmit={save}>
            <label htmlFor="memory-text">Memory text</label>
            <textarea id="memory-text" readOnly={busy} required rows={5} value={draft} onChange={(event) => setDraft(event.target.value)} />
            <label htmlFor="memory-source">Source reference (optional)</label>
            <input id="memory-source" readOnly={busy} maxLength={128} pattern="[A-Za-z0-9._~\-]+"
              title="Use letters, numbers, periods, underscores, tildes or hyphens" value={sourceRef}
              onChange={(event) => setSourceRef(event.target.value)} />
            <details><summary>Optional metadata</summary><label htmlFor="metadata">Metadata JSON</label>
              <textarea id="metadata" readOnly={busy} rows={3} value={metadata} onChange={(event) => setMetadata(event.target.value)} /></details>
            <div className="actions"><button className="primary" type="submit" disabled={busy}>Save memory</button>
              <button className="quiet" type="button" disabled={busy} onClick={() => setDraft("I prefer a paper notebook for meetings.")}>Use sample text</button></div>
          </form>
        </section>
        <section className="panel context" aria-labelledby="context">
          <h2 id="context">Agent context preview</h2>
          <p className="keyline">{selected.length} of {contextLimit} selected</p>
          {selected.length === 0 ? <p className="empty">Select a stored memory to preview its context.</p> : <>
            <ol aria-label="Selected memory IDs">{selected.map(({ id }) => <li key={id}>
              <div className="section-row"><code>{id}</code>
                <button className="quiet" type="button" disabled={busy}
                  aria-label={`Remove ${id} from context`} onClick={() => unselect(id)}>Remove</button></div>
            </li>)}</ol>
            <button className="primary" type="button" disabled={busy} onClick={assembleContext}>Assemble context</button>
          </>}
          {assembling && <p role="status">Checking selected memories…</p>}
          {contextNotice && <NoticeBox notice={contextNotice} />}
          {contextPreview && <>
            <h3>Assembled context</h3>
            <ol aria-label="Assembled context">{contextPreview.map(({ id, text }) => <li key={id}>
              <p className="record-text">{text}</p><code>{id}</code>
            </li>)}</ol>
          </>}
        </section>
      </div>
    </div>
  </>;
}
