import { useEffect, useRef, useState, type FormEvent } from "react";

type Match = { id: string; text: string; revision: string | null; source_ref: string | null };

export function Assistant({ csrf, onExpired }: { csrf: string; onExpired: () => void }) {
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [issue, setIssue] = useState("");
  const [items, setItems] = useState<Match[]>();
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);

  async function search(event: FormEvent) {
    event.preventDefault();
    if (active.current || !query.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setIssue("");
    setItems(undefined);
    try {
      const response = await fetch("/api/demo/assistant", {
        method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Memory-CSRF": csrf },
        body: JSON.stringify({ query }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) return onExpired();
      if (response.status === 400) return setIssue("Enter a search up to 1,024 UTF-8 bytes.");
      if (!response.ok) throw new Error();
      const result = await response.json() as { items: Match[] };
      if (!Array.isArray(result.items)) throw new Error();
      if (!controller.signal.aborted) setItems(result.items);
    } catch {
      if (!controller.signal.aborted) setIssue("Assistant unavailable. Try the search again.");
    } finally {
      active.current = undefined;
      setPending(false);
    }
  }

  return <section className="panel context session-bar" aria-labelledby="assistant">
    <h2 id="assistant">Memory Assistant</h2>
    <p className="keyline">Find up to five saved memories by keyword. This read runs locally without a model.</p>
    <form onSubmit={(event) => void search(event)}>
      <label htmlFor="assistant-query">Assistant query</label>
      <div className="inline">
        <input id="assistant-query" value={query} disabled={pending} autoComplete="off"
          onChange={(event) => { setQuery(event.target.value); setItems(undefined); setIssue(""); }} />
        <button type="submit" className="primary" disabled={pending || !query.trim()}>Search with assistant</button>
      </div>
    </form>
    {pending && <p role="status">Searching with assistant…</p>}
    {issue && <p className="notice" role="alert">{issue}</p>}
    {items && (items.length === 0 ? <p className="empty" role="status">No assistant matches.</p> :
      <ol aria-label="Assistant matches">{items.map((item) => <li key={item.id}>
        <p className="record-text">{item.text}</p>
        <div>ID <code>{item.id}</code></div>
        {item.revision && <div>Revision <code>{item.revision}</code></div>}
        {item.source_ref && <div>Source <code>{item.source_ref}</code></div>}
      </li>)}</ol>)}
  </section>;
}
