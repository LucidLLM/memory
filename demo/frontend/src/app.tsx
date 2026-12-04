import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createHostMemoryClient, MemoryApiError, type JsonObject, type Memory } from "@lucidnodes/memory/browser";
import { MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidnodes/memory-react";

type Alias = "Mira" | "Riley";
type Session = { alias: Alias; userId: string; csrf: string; generation: string };
type Notice = { message: string; requestId?: string };
type Intent = { text: string; metadata: string; key: string };

async function sessionRequest(method: "GET" | "POST" | "DELETE", options: { alias?: Alias; csrf?: string; signal?: AbortSignal } = {}) {
  const headers = new Headers();
  if (options.alias) headers.set("Content-Type", "application/json");
  if (options.csrf) headers.set("X-Memory-CSRF", options.csrf);
  const reply = await fetch("/api/demo/session", {
    method, credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store", headers,
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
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

function failure(error: unknown, action: "read" | "write"): Notice {
  if (!(error instanceof MemoryApiError)) return { message: "The demo could not complete this action." };
  let message: string;
  if (error.code === "not_found") message = "This record is unavailable for the current session.";
  else if (error.code === "validation_error" || error.kind === "validation") message = "Check the memory text and metadata.";
  else if (error.code === "idempotency_conflict") message = "This save key belongs to a different draft.";
  else if (action === "write") message = "The write could not be confirmed. Recall the record before retrying.";
  else message = "Memory is unavailable. Retry this read when the service is ready.";
  return { message, ...(error.requestId ? { requestId: error.requestId } : {}) };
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
    sessionWork.current?.abort();
    sessionWork.current = controller;
    void sessionRequest("GET", { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setSession(value);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setSession(null);
        setIssue({ message: "The application host is unavailable." });
      }
    });
    return () => controller.abort();
  }, [refreshSession]);
  useEffect(() => () => sessionWork.current?.abort(), []);

  const csrf = session?.csrf;
  const client = useMemo(() => createHostMemoryClient({ basePath: "/api/memory", csrfToken: () => csrf }), [csrf]);
  async function choose(alias?: Alias) {
    if (writePending) return;
    sessionWork.current?.abort();
    const controller = new AbortController();
    sessionWork.current = controller;
    setPending(true);
    setIssue(undefined);
    try {
      const next = await sessionRequest(alias ? "POST" : "DELETE", {
        signal: controller.signal, ...(alias ? { alias } : {}), ...(csrf ? { csrf } : {}),
      });
      if (!controller.signal.aborted) setSession(next);
    } catch {
      if (!controller.signal.aborted) setIssue({ message: "The session could not change. Refresh it before trying again." });
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }
  function expire() {
    sessionWork.current?.abort();
    setWritePending(false);
    setPending(false);
    setSession(null);
    setIssue({ message: "Your demo session ended. Select an identity to continue." });
  }

  return <>
    <header className="top">
      <div className="top-inner">
        <div className="brand"><span aria-hidden="true" className="brand-mark">M</span><div><strong>Memory</strong><span>by Lucid Nodes</span></div></div>
        {session && <span className="identity">Signed in as <strong>{session.alias}</strong></span>}
      </div>
    </header>
    <main className="wrap">
      <div className="intro"><h1>Memory dashboard</h1><p>Save and recall facts for a local demo identity.</p></div>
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
        <Workspace key={session.generation} userId={session.userId} onExpired={expire} onWritePending={setWritePending} />
      </MemoryProvider>}
    </main>
  </>;
}

function SearchResults({ userId, term, open, onExpired }: {
  userId: string; term: string; open: (id: string) => void; onExpired: () => void;
}) {
  const state = useMemorySearch({ userId, query: term });
  useEffect(() => {
    if (state.status === "error" && state.error.code === "session_required") onExpired();
  }, [state.status, state.status === "error" ? state.error : undefined, onExpired]);
  if (state.status === "loading") return <p role="status">Searching…</p>;
  if (state.status === "empty") return <p className="empty">No matching memories.</p>;
  if (state.status === "error") return <NoticeBox notice={failure(state.error, "read")} />;
  if (state.status === "success") return <ul className="records">{state.items.map((item) =>
    <li key={item.id}><button className="record" type="button" onClick={() => open(item.id)}>{item.text}</button></li>)}</ul>;
  return null;
}

function Workspace({ userId, onExpired, onWritePending }: {
  userId: string; onExpired: () => void; onWritePending: (pending: boolean) => void;
}) {
  const client = useMemoryClient();
  const [items, setItems] = useState<Memory[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listNotice, setListNotice] = useState<Notice>();
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState("");
  const [metadata, setMetadata] = useState("");
  const [detail, setDetail] = useState<Memory>();
  const [edit, setEdit] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [selected, setSelected] = useState<Memory[]>([]);
  const [notice, setNotice] = useState<Notice>();
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController>();
  const intent = useRef<Intent>();
  const expire = useRef(onExpired);
  expire.current = onExpired;

  useEffect(() => {
    const controller = new AbortController();
    setListLoading(true);
    setListNotice(undefined);
    void client.list({ userId }, { signal: controller.signal }).then((page) => {
      if (!controller.signal.aborted) setItems(page.items);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof MemoryApiError && error.code === "session_required") expire.current();
      else setListNotice(failure(error, "read"));
    }).finally(() => {
      if (!controller.signal.aborted) setListLoading(false);
    });
    return () => controller.abort();
  }, [client, userId, revision]);
  useEffect(() => () => active.current?.abort(), []);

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
      if (!controller.signal.aborted) complete(result);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof MemoryApiError && error.code === "session_required") onExpired();
        else setNotice(failure(error, action));
      }
    } finally {
      if (active.current === controller) active.current = undefined;
      if (!controller.signal.aborted) {
        setBusy(false);
        if (action === "write") onWritePending(false);
      }
    }
  }

  function reload() { setRevision((value) => value + 1); }
  function inspect(id: string) {
    void run("read", (signal) => client.get({ userId, id }, { signal }), (record) => {
      setDetail(record);
      setEdit(record.text);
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
    if (!intent.current || intent.current.text !== draft || intent.current.metadata !== metadata) {
      intent.current = { text: draft, metadata, key: crypto.randomUUID() };
    }
    const idempotencyKey = intent.current.key;
    void run("write", async (signal) => {
      const receipt = await client.add({ userId, text: draft, ...(attributes === undefined ? {} : { metadata: attributes }) },
        { signal, idempotencyKey });
      return client.get({ userId, id: receipt.id }, { signal });
    }, (record) => {
      setDraft("");
      setMetadata("");
      intent.current = undefined;
      setDetail(record);
      setEdit(record.text);
      setConfirm(false);
      setFeedback("Memory saved.");
      reload();
    });
  }

  function update(event: FormEvent) {
    event.preventDefault();
    if (!detail) return;
    const id = detail.id;
    void run("write", (signal) => client.update({ userId, id, patch: { text: edit } }, { signal }), (record) => {
      setDetail(record);
      setSelected((records) => records.map((item) => item.id === id ? record : item));
      setFeedback("Memory updated.");
      reload();
    });
  }

  function remove() {
    if (!detail) return;
    const id = detail.id;
    void run("write", (signal) => client.delete({ userId, id }, { signal }), () => {
      setDetail(undefined);
      setConfirm(false);
      setSelected((records) => records.filter((item) => item.id !== id));
      setFeedback("Memory deleted.");
      reload();
    });
  }

  return <>
    {feedback && <p className="feedback" role="status">{feedback}</p>}
    {notice && <NoticeBox notice={notice} />}
    <div className="grid">
      <div className="stack">
        <section className="panel" aria-labelledby="recall">
          <h2 id="recall">Recall memories</h2>
          <form className="search" onSubmit={(event) => { event.preventDefault(); setTerm(query.trim()); setAttempt(attempt + 1); }}>
            <label htmlFor="query">Search text</label>
            <div className="inline"><input id="query" value={query} onChange={(event) => setQuery(event.target.value)} />
              <button className="primary" type="submit">Search</button></div>
          </form>
          {term && <SearchResults key={`${term}:${attempt}:${revision}`} userId={userId} term={term} open={inspect} onExpired={onExpired} />}
        </section>
        <section className="panel" aria-labelledby="stored">
          <div className="section-row"><h2 id="stored">Stored memories</h2><button className="quiet" onClick={reload}>Refresh memories</button></div>
          {listLoading && <p role="status">Loading stored memories…</p>}
          {listNotice && <><NoticeBox notice={listNotice} /><button className="quiet" onClick={reload}>Retry reading memories</button></>}
          {!listLoading && !listNotice && items.length === 0 && <p className="empty">No stored memories yet.</p>}
          <ul className="records">{items.map((item) => <li key={item.id}>
            <button className="record" onClick={() => inspect(item.id)}>{item.text}</button></li>)}</ul>
        </section>
        {detail && <section className="panel" aria-labelledby="details">
          <h2 id="details">Memory details</h2>
          <p className="record-text">{detail.text}</p><p className="keyline">Record ID <code>{detail.id}</code></p>
          {Object.keys(detail.metadata).length > 0 && <pre aria-label="Stored metadata">{JSON.stringify(detail.metadata, null, 2)}</pre>}
          <label className="checkbox"><input type="checkbox" checked={selected.some((item) => item.id === detail.id)}
            onChange={(event) => setSelected(event.target.checked ? [...selected, detail] : selected.filter((item) => item.id !== detail.id))} />
            Include in context</label>
          <form onSubmit={update} className="edit">
            <label htmlFor="edit-text">Edit memory text</label>
            <textarea id="edit-text" readOnly={busy} value={edit} required onChange={(event) => setEdit(event.target.value)} />
            <div className="actions"><button type="submit" className="primary" disabled={busy}>Save changes</button>
              <button type="button" className="quiet danger" disabled={busy} onClick={() => setConfirm(true)}>Delete memory</button></div>
          </form>
          {confirm && <div className="confirm" role="group" aria-label="Confirm deletion">
            <p>Delete this memory from the current scope?</p>
            <div className="actions"><button className="danger action" disabled={busy} onClick={remove}>Confirm deletion</button>
              <button className="quiet" onClick={() => setConfirm(false)}>Keep memory</button></div>
          </div>}
        </section>}
      </div>
      <div className="stack">
        <section className="panel remember" aria-labelledby="remember">
          <h2 id="remember">Remember a fact</h2>
          <form onSubmit={save}>
            <label htmlFor="memory-text">Memory text</label>
            <textarea id="memory-text" readOnly={busy} required rows={5} value={draft} onChange={(event) => setDraft(event.target.value)} />
            <details><summary>Optional metadata</summary><label htmlFor="metadata">Metadata JSON</label>
              <textarea id="metadata" readOnly={busy} rows={3} value={metadata} onChange={(event) => setMetadata(event.target.value)} /></details>
            <div className="actions"><button className="primary" type="submit" disabled={busy}>Save memory</button>
              <button className="quiet" type="button" disabled={busy} onClick={() => setDraft("I prefer a paper notebook for meetings.")}>Use sample text</button></div>
          </form>
        </section>
        <section className="panel context" aria-labelledby="context">
          <h2 id="context">Agent context preview</h2>
          {selected.length === 0 ? <p className="empty">Select a stored memory to preview its context.</p> :
            <ul>{selected.map((item) => <li key={item.id}><p>{item.text}</p><code>{item.id}</code></li>)}</ul>}
        </section>
      </div>
    </div>
  </>;
}
