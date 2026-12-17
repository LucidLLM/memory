import { useEffect, useRef, useState, type FormEvent } from "react";
import { schemas, type AssistantApplyReceipt } from "@lucidllm/memory-contracts";

type Match = { id: string; text: string; revision: string | null; source_ref: string | null };

type SearchResult = { items: Match[]; request_id?: string };

function ReceiptLookup({ items, request_id }: SearchResult) {
  return <div className="correlation">
    {request_id && <p>Memory request ID <code>{request_id}</code></p>}
    {request_id && items.every((item) => item.revision) ? <>
      <p>Ordered revisions <code>{`{${items.map((item) => item.revision).join(",")}}`}</code></p>
      <p>Only the operator can verify a receipt.</p>
    </> : <p>Receipt comparison unavailable.</p>}
  </div>;
}

type Session = { csrf: string; onExpired: () => void };
type Evidence = { revision: string; evidence_refs: string[] };
type Inspection = { current: Evidence; retained: Evidence[] };

function EvidenceRow({ item }: { item: Evidence }) {
  return <div>
    <code>{item.revision}</code>
    <div>{item.evidence_refs.length ? item.evidence_refs.map((ref) => <span key={ref}><code>{ref}</code>{" "}</span>) : "No evidence IDs."}</div>
  </div>;
}

function Inspect({ id, revision, csrf, onExpired }: Session & { id: string; revision: string }) {
  const [details, setDetails] = useState<Inspection>();
  const [pending, setPending] = useState(false);
  const [issue, setIssue] = useState("");
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);

  async function inspect() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setDetails(undefined);
    setIssue("");
    setPending(true);
    try {
      const response = await fetch("/api/demo/assistant/inspect", {
        method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Memory-CSRF": csrf },
        body: JSON.stringify({ id, revision }), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) return onExpired();
      if (response.status === 404) return setIssue("This match is no longer current. Search again.");
      if (!response.ok) throw new Error();
      const result = await response.json() as Inspection;
      if (result.current.revision !== revision || !Array.isArray(result.retained) ||
          ![result.current, ...result.retained].every((row) => typeof row.revision === "string" &&
            Array.isArray(row.evidence_refs) && row.evidence_refs.every((ref) => typeof ref === "string"))) throw new Error();
      if (!controller.signal.aborted) setDetails(result);
    } catch {
      if (!controller.signal.aborted) setIssue("Evidence unavailable. Try again.");
    } finally {
      active.current = undefined;
      setPending(false);
    }
  }

  return <>
    <button type="button" disabled={pending} onClick={() => void inspect()}>Inspect evidence</button>
    {pending && <p role="status">Loading evidence…</p>}
    {issue && <p className="notice" role="alert">{issue}</p>}
    {details && <div aria-label="Revision evidence" role="group">
      <h3>Current revision</h3>
      <EvidenceRow item={details.current} />
      <h3>Retained revisions</h3>
      {details.retained.length ? details.retained.map((item) => <EvidenceRow key={item.revision} item={item} />) :
        <p>No retained revisions.</p>}
    </div>}
  </>;
}

const [inactive, live] = schemas.AssistantResolveResult.options;
const livePreference = live.extend({ text: schemas.Memory.shape.text });
const preferenceReply = inactive.or(livePreference);
type PreferenceRequest = ["" | "/prepare" | "/cancel"] | ["/preview-delete" | "/prepare-delete", ReturnType<typeof livePreference.parse>];
const previewReply = livePreference.omit({ state: true }).extend({ warning: schemas.Memory.shape.text });
const deletionEffect = "Deleting this response style would remove its text, evidence and retained history and permanently retire its key.";
const deletionWarning = deletionEffect + " This preview does not check holds, reserve the revision or authorize deletion.";
const reviewWarning = deletionEffect + " This review does not check holds, reserve the revision or authorize deletion.";

const reviewReply = schemas.AssistantApplyInput.options[0].pick({ text: true, expires_at: true }).extend({
  current: preferenceReply, handle: schemas.AssistantResolveInput.shape.key,
});

const deleteReviewReply = schemas.AssistantApplyInput.options[1].pick({ action: true, expires_at: true }).extend({
  current: livePreference, handle: schemas.AssistantResolveInput.shape.key, warning: schemas.Memory.shape.text,
});

export type Approval = {
  handle: string;
  target: { id: string; revision: string } | null;
};
export type ApprovalResult =
  | { state: "sending" | "expired" | "conflict" | "missing" }
  | { state: "saved"; receipt: AssistantApplyReceipt }
  | { state: "unknown"; approval: Approval };
type Confirmation = {
  enabled: boolean; busy: boolean; result: ApprovalResult | undefined;
  approve: (approval: Approval, retry: boolean) => void;
  clear: () => void;
};

export async function sendApproval(csrf: string, approval: Approval, retry: boolean, signal: AbortSignal): Promise<ApprovalResult> {
  const { handle, target } = approval;
  try {
    const response = await fetch("/api/demo/assistant/preference/" + (retry ? "reconcile" : "confirm"), {
      method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json", "X-Memory-CSRF": csrf },
      body: JSON.stringify({ handle }), signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (response.status === 401) return { state: "expired" };
    if (response.status === 403 && schemas.Error.parse(await response.json()).error.code === "csrf_rejected") {
      return { state: "expired" };
    }
    if (response.status === 404 && schemas.Error.parse(await response.json()).error.code === "not_found") {
      return { state: "missing" };
    }
    if (response.status === 409) {
      const { error } = schemas.Error.parse(await response.json());
      if (["revision_conflict", "key_taken", "source_review_required", "unchanged", "review_expired"].includes(error.code)) {
        return { state: "conflict" };
      }
    }
    if (response.status === 200 && response.headers.get("content-type")?.split(";")[0] === "application/json") {
      const receipt = schemas.AssistantApplyReceipt.parse(await response.json());
      const matches = target ? receipt.outcome === "corrected" && receipt.id.toLowerCase() === target.id.toLowerCase() &&
        receipt.revision.toLowerCase() !== target.revision.toLowerCase() : receipt.outcome === "created";
      if (matches) return { state: "saved", receipt };
    }
  } catch {
    // The host may have committed before a timeout, disconnect or malformed receipt.
  }
  return { state: "unknown", approval };
}

function ConfirmationStatus({ confirmation, pending }: { confirmation: Confirmation; pending: boolean }) {
  const { result, busy, approve } = confirmation;
  if (result?.state === "sending") return <p role="status">Saving response style…</p>;
  if (result?.state === "unknown") return <>
    <p role="alert" className="notice">The response style may have been saved. Reconcile in this session.
      Before expiry this can still apply the change. Reloading or switching users loses recovery.</p>
    <button type="button" disabled={busy || pending}
      onClick={() => approve(result.approval, true)}>Reconcile response style</button>
  </>;
  if (result?.state === "missing") return <p role="alert" className="notice">Review unavailable.
    Check the current response style and consult the operator before approving another change.</p>;
  if (result?.state === "conflict") return <p role="alert" className="notice">Review expired or no longer matches.
    Check the current response style before preparing another review.</p>;
  if (result?.state !== "saved") return null;
  const { receipt } = result;
  return <div aria-label="Last response style receipt" role="group">
    <h4>Last response style receipt</h4>
    <p role="status">{receipt.outcome === "created" ? "Response style created." : "Response style corrected."}</p>
    <div>ID <code>{receipt.id}</code></div>
    <div>Revision <code>{receipt.revision}</code></div>
    <div>Sequence <code>{receipt.sequence}</code></div>
  </div>;
}

function Preference({ csrf, onExpired, canReview, canPreview, canReviewDeletion, confirmation }: Session & {
  canReview: boolean; canPreview: boolean; canReviewDeletion: boolean; confirmation: Confirmation;
}) {
  const [result, setResult] = useState<ReturnType<typeof preferenceReply.parse>>();
  const [draft, setDraft] = useState("");
  const [review, setReview] = useState<ReturnType<typeof reviewReply.parse | typeof deleteReviewReply.parse>>();
  const [previewed, setPreviewed] = useState(false);
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);
  const [issue, setIssue] = useState("");
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!review) return;
    const timer = setTimeout(() => {
      setReview(undefined);
      setStatus("Review expired. Prepare a new review.");
    }, Date.parse(review.expires_at) - Date.now());
    return () => clearTimeout(timer);
  }, [review]);

  async function request(...[action, preview]: PreferenceRequest) {
    if (active.current || sending || (action && locked)) return;
    if (confirmation.result?.state === "conflict" || confirmation.result?.state === "missing") confirmation.clear();
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setResult(action === "/preview-delete" ? preview : undefined);
    setPreviewed(false);
    setReview(undefined);
    setIssue("");
    setStatus(action === "/prepare-delete" ? "Preparing deletion review…" : preview ? "Loading deletion preview…" : action === "/cancel" ? "Cancelling review…" :
      action === "/prepare" ? "Preparing review…" : "Loading response style…");
    try {
      const body = preview ? { id: preview.id, revision: preview.revision } :
        action === "/cancel" ? { handle: review!.handle } : action === "/prepare" ? { text: draft } : {};
      const response = await fetch("/api/demo/assistant/preference" + action, {
        method: "POST", mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-Memory-CSRF": csrf },
        body: JSON.stringify(body), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      });
      if (controller.signal.aborted) return;
      setStatus("");
      if (response.status === 401 || response.status === 403) return onExpired();
      if (action === "/cancel") {
        if (response.status !== 204) throw new Error();
        if ("text" in review!) setDraft("");
        return setStatus("Review cancelled. No changes saved.");
      }
      if (response.status === 404) {
        setResult(undefined);
        return setIssue("The response style changed or this service does not support it. Check again.");
      }
      if (response.status === 409 && (action === "/prepare" || action === "/prepare-delete")) {
        if (response.headers.get("content-type")?.split(";")[0] !== "application/json") throw new Error();
        const { error } = schemas.Error.parse(await response.json());
        if (controller.signal.aborted) return;
        if (error.code === "preference_pending") {
          return setIssue("An earlier confirmation is pending. Wait for it to finish. If needed, reconcile on the original page. If that page was closed or reloaded, consult the operator.");
        }
        if (action === "/prepare-delete") throw new Error();
        if (error.code === "unchanged") return setIssue("This response style is already saved. Edit the proposal.");
        if (error.code === "source_review_required") return setIssue("Before editing, check the creation source in Memory details and use Inspect evidence for evidence IDs. If you need help, consult the operator.");
        throw new Error();
      }
      if (preview) {
        if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json") throw new Error();
        const value = await response.json();
        if (controller.signal.aborted) return;
        const reply = action === "/preview-delete" ? previewReply.parse(value) : deleteReviewReply.parse(value);
        const target = "current" in reply ? reply.current : reply;
        if (target.id !== preview.id || target.revision !== preview.revision || target.text !== preview.text) throw new Error();
        if ("current" in reply) {
          const remaining = Date.parse(reply.expires_at) - Date.now();
          if (reply.warning !== reviewWarning || remaining <= 0 || remaining > 300_000) throw new Error();
          return setReview(reply);
        }
        if (reply.warning !== deletionWarning) throw new Error();
        setPreviewed(true);
        return setStatus(deletionWarning);
      }
      if (response.status === 400 || response.status === 413) return setIssue("Check the proposed text and shorten it if needed.");
      if (response.status !== 200) throw new Error();
      const value = await response.json();
      if (controller.signal.aborted) return;
      if (!action) return setResult(preferenceReply.parse(value));
      const next = reviewReply.parse(value);
      const remaining = Date.parse(next.expires_at) - Date.now();
      if (next.text !== draft || next.current.state === "retired" ||
          (next.current.state === "live" && next.current.text === draft) ||
          remaining <= 0 || remaining > 300_000) throw new Error();
      setReview(next);
    } catch {
      if (controller.signal.aborted) return;
      setStatus("");
      setResult(undefined);
      setIssue(action === "/prepare-delete" ? "Deletion review unavailable. Check the response style and try again." :
        preview ? "Deletion preview unavailable. Check the response style and try again." :
        action === "/cancel" ? "Cancellation unconfirmed. The review may remain until expiry." :
        action === "/prepare" ? "Review unavailable. Check the response style and try again." : "Response style unavailable. Try again.");
    } finally {
      active.current = undefined;
      setPending(false);
    }
  }

  const current = review?.current ?? result;
  const sending = confirmation.result?.state === "sending";
  const recovering = confirmation.result?.state === "unknown";
  const locked = pending || sending || recovering;
  return <div role="group" aria-label="Response style">
    <h3>Response style</h3>
    <button type="button" className="quiet" disabled={pending || sending || !!review} onClick={() => void request("")}>Check response style</button>
    {canReview && <>
      <label htmlFor="proposed-style">Proposed response style</label>
      <textarea id="proposed-style" rows={3} value={draft} disabled={locked} autoComplete="off"
        onChange={(event) => {
          setDraft(event.target.value);
          setPreviewed(false);
          setReview(undefined);
          setStatus("");
          setIssue("");
        }} />
      <button type="button" disabled={locked || !!review || !draft.trim()} onClick={() => void request("/prepare")}>Prepare review</button>
      <p className="keyline">{confirmation.enabled ? "Review the comparison before you confirm a save." : "Review only. Nothing will be saved."}</p>
      {confirmation.enabled && <ConfirmationStatus confirmation={confirmation} pending={pending} />}
    </>}
    {status && <p role="status">{status}</p>}
    {issue && <p className="notice" role="alert">{issue}</p>}
    {review && <h4>Current response style</h4>}
    {current?.state === "absent" && <p role="status">No response style saved.</p>}
    {current?.state === "retired" && <p role="status">This response style was retired and cannot be reused.</p>}
    {current?.state === "live" && <div role="status">
      <p className="record-text">{current.text}</p>
      <div>ID <code>{current.id}</code></div>
      <div>Revision <code>{current.revision}</code></div>
    </div>}
    {canReview && canPreview && result?.state === "live" && !recovering && <>
      <button type="button" className="quiet" aria-disabled={locked} onClick={() => void request("/preview-delete", result)}>Preview response style deletion</button>
      {canReviewDeletion && previewed &&
        <button type="button" className="quiet" onClick={() => void request("/prepare-delete", result)}>Prepare deletion review</button>}
    </>}
    {review && <>
      {"action" in review ? <>
        <h4>Deletion review</h4>
        <p className="notice" role="status">{review.warning}</p>
      </> : <>
        <h4>Proposed response style</h4>
        <p className="record-text">{review.text}</p>
      </>}
      <p role="status">Review expires at <time dateTime={review.expires_at}>{review.expires_at}</time>.</p>
      <button type="button" onClick={() => void request("/cancel")}>Cancel review</button>
      {"text" in review && confirmation.enabled && <button type="button" className="primary" disabled={confirmation.busy}
        onClick={() => {
          const { current, handle } = review;
          setReview(undefined);
          confirmation.approve({ handle, target: current.state === "live" ? { id: current.id, revision: current.revision } : null }, false);
        }}>Confirm response style</button>}
    </>}
  </div>;
}

export function Assistant({ csrf, onExpired, preference, preferenceReview, preferenceDeletePreview, preferenceDeleteReview, confirmation }: Session & {
  preference: boolean; preferenceReview: boolean; preferenceDeletePreview: boolean; preferenceDeleteReview: boolean; confirmation: Confirmation;
}) {
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(false);
  const [issue, setIssue] = useState("");
  const [result, setResult] = useState<SearchResult>();
  const items = result?.items;
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);

  async function search(event: FormEvent) {
    event.preventDefault();
    if (active.current || !query.trim()) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setIssue("");
    setResult(undefined);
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
      const page = await response.json() as SearchResult;
      if (!Array.isArray(page.items)) throw new Error();
      if (!controller.signal.aborted) setResult(page);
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
          onChange={(event) => { setQuery(event.target.value); setResult(undefined); setIssue(""); }} />
        <button type="submit" className="primary" disabled={pending || !query.trim()}>Search with assistant</button>
      </div>
    </form>
    {pending && <p role="status">Searching with assistant…</p>}
    {issue && <p className="notice" role="alert">{issue}</p>}
    {result && <ReceiptLookup {...result} />}
    {items && (items.length === 0 ? <p className="empty" role="status">No assistant matches.</p> :
      <ol aria-label="Assistant matches">{items.map((item) => <li key={item.id}>
        <p className="record-text">{item.text}</p>
        <div>ID <code>{item.id}</code></div>
        {item.revision && <div>Revision <code>{item.revision}</code></div>}
        {item.source_ref && <div>Source <code>{item.source_ref}</code></div>}
        {item.revision && <Inspect id={item.id} revision={item.revision} csrf={csrf} onExpired={onExpired} />}
      </li>)}</ol>)}
    {preference && <Preference csrf={csrf} onExpired={onExpired} canReview={preferenceReview} canPreview={preferenceDeletePreview} canReviewDeletion={preferenceDeleteReview} confirmation={confirmation} />}
  </section>;
}
