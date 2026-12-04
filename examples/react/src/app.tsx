import { useEffect, useMemo, useRef, useState } from "react";
import { createHostMemoryClient, MemoryApiError } from "@lucidnodes/memory/browser";
import { MemoryProvider, useMemoryClient, useMemorySearch } from "@lucidnodes/memory-react";

type Session = { alias: "Mira" | "Riley"; userId: string; csrf: string; generation: string };

async function identity(alias?: Session["alias"], csrf?: string, signal?: AbortSignal) {
  const response = await fetch("/api/demo/session", {
    method: alias ? "POST" : "GET", credentials: "same-origin", mode: "same-origin", redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    ...(alias ? { headers: { "Content-Type": "application/json", ...(csrf ? { "X-Memory-CSRF": csrf } : {}) },
      body: JSON.stringify({ alias }) } : {}),
  });
  if (!response.ok) throw new Error("The demo host did not resolve the session.");
  return (await response.json() as { session: Session | null }).session;
}

export function Example() {
  const [session, setSession] = useState<Session | null>();
  const [changing, setChanging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const csrf = session?.csrf;
  const client = useMemo(() => createHostMemoryClient({ basePath: "/api/memory", csrfToken: () => csrf }), [csrf]);
  useEffect(() => {
    const controller = new AbortController();
    void identity(undefined, undefined, controller.signal).then((value) => {
      if (!controller.signal.aborted) setSession(value);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setSession(null);
        setError(true);
      }
    });
    return () => controller.abort();
  }, []);
  async function signIn(alias: Session["alias"]) {
    if (saving) return;
    setChanging(true);
    setError(false);
    try { setSession(await identity(alias, csrf)); }
    catch { setError(true); }
    finally { setChanging(false); }
  }
  return <>
    <h1>LucidLLM Memory React example</h1>
    {error && <p role="alert">The application session could not be loaded.</p>}
    {session && <p>Signed in as {session.alias}</p>}
    <button disabled={changing || saving || session === undefined} onClick={() => void signIn("Mira")}>Select Mira</button>
    <button disabled={changing || saving || session === undefined} onClick={() => void signIn("Riley")}>Select Riley</button>
    {session && !changing && <MemoryProvider client={client} sessionKey={session.generation}>
      <Search key={session.generation} userId={session.userId} onSaving={setSaving} />
    </MemoryProvider>}
  </>;
}

function Search({ userId, onSaving }: { userId: string; onSaving: (value: boolean) => void }) {
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [receipt, setReceipt] = useState("");
  const [error, setError] = useState("");
  const [writing, setWriting] = useState(false);
  const client = useMemoryClient();
  const pending = useRef<AbortController>();
  const createKey = useRef<string>();
  useEffect(() => () => pending.current?.abort(), []);
  const result = useMemorySearch({ userId, query });

  async function add() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setWriting(true);
    onSaving(true);
    if (createKey.current == null) {
      createKey.current = crypto.randomUUID();
    }
    setError("");
    try {
      const receipt = await client.add({ userId, text: "Keeps a synthetic notebook for planning." },
        { signal: controller.signal, idempotencyKey: createKey.current });
      if (!controller.signal.aborted) {
        createKey.current = undefined;
        setReceipt(receipt.id);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof MemoryApiError && failure.requestId ? `Save unavailable. Request ${failure.requestId}` : "Save unavailable.");
      }
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) {
        setWriting(false);
        onSaving(false);
      }
    }
  }
  return <>
    <p><button disabled={writing} onClick={() => void add()}>Save sample notebook</button></p>
    {receipt && <p role="status">Saved record <code>{receipt}</code></p>}
    {error && <p role="alert">{error}</p>}
    <form onSubmit={(event) => { event.preventDefault(); setQuery(draft); }}>
      <label htmlFor="example-query">Search text</label>
      <input id="example-query" value={draft} onChange={(event) => setDraft(event.target.value)} required />
      <button type="submit">Search</button>
    </form>
    {result.status === "loading" && <p role="status">Searching…</p>}
    {result.status === "empty" && <p>No matching memories.</p>}
    {result.status === "error" && <p role="alert">Recall unavailable. {result.error.requestId && `Request ${result.error.requestId}`}</p>}
    {result.status === "success" && <ul>{result.items.map((item) => <li key={item.id}>{item.text} <code>{item.id}</code></li>)}</ul>}
  </>;
}
