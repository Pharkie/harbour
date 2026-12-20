import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { shortDateTime } from "../lib/format";
import type { NotificationItem, NotificationsResponse, NotificationState, NotificationUpdate } from "../lib/notifications";
import { HarbourTabs } from "./HarbourTabs";
import { api } from "./apiFetch";
import { inputCls } from "./field-styles";
import { useNotifications } from "./notifications-context";
import { useConfirm } from "./useConfirm";
import { LoadError } from "./useLoad";

const TABS: { key: NotificationState; label: string; empty: string }[] = [
  { key: "attention", label: "Needs attention", empty: "Nothing needs attention." },
  { key: "underway", label: "Underway", empty: "No work underway." },
  { key: "resolved", label: "Resolved", empty: "No resolved notifications yet." },
];
const area = (item: NotificationItem) => item.kind === "duplicates" ? "People" : "Payments";
const roleName = (role: NotificationItem["role"]) => role === "membership" ? "Membership Secretary" : "Treasurer";
const dateText = (iso: string) => shortDateTime(new Date(iso));

export function Notifications() {
  const { data, loading, error, reload, setData } = useNotifications();
  const [params, setParams] = useSearchParams();
  const [actionError, setActionError] = useState<string | null>(null);
  const items = data?.items ?? [];
  const requested = items.find((item) => item.id === params.get("id"));
  const tab = TABS.find((t) => t.key === params.get("tab")) ?? TABS.find((t) => t.key === requested?.state) ?? TABS[0]!;
  const rows = items.filter((item) => item.state === tab.key);
  const selected = rows.find((item) => item.id === requested?.id) ?? rows[0];

  return (
    <div className="mx-auto w-full max-w-6xl min-w-0">
      <h1 className="px-4 py-5 font-serif text-ui-page font-semibold sm:px-7">Notifications</h1>
      {error ? (
        <div className="space-y-3 px-4 sm:px-7">
          <LoadError message={error} />
          <button className="btn btn-ghost" onClick={reload}>Try again</button>
        </div>
      ) : loading && !data ? (
        <p role="status" className="px-4 text-ui text-foreground-subtle sm:px-7">Loading notifications…</p>
      ) : data && !data.enabled ? (
        <p className="px-4 text-ui text-foreground-subtle sm:px-7">Notifications are unavailable.</p>
      ) : data && (
        <>
          <div className="max-sm:[&_[role=tablist]]:px-1 max-sm:[&_[role=tab]]:px-1.5">
            <HarbourTabs label="Notification status" items={TABS.map((t) => ({ ...t, count: items.filter((item) => item.state === t.key).length }))} value={tab.key} onChange={(key) => { setActionError(null); setParams({ tab: key }); }} />
          </div>
          <LoadError message={actionError} className="px-4 pt-4 text-ui-xs text-danger sm:px-7" />
          <div className="grid gap-4 px-4 py-5 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:px-7">
            <ul aria-label={tab.label} className="min-w-0 self-start overflow-hidden rounded-(--radius-lg) border border-border bg-surface divide-y divide-border">
              {rows.length === 0 && <li className="p-4 text-ui text-foreground-subtle">{tab.empty}</li>}
              {rows.map((item) => (
                <li key={item.id}>
                  <button type="button" aria-current={item.id === selected?.id ? "true" : undefined} className={`block w-full break-words border-l-2 px-4 py-3 text-left hover:bg-recessed ${item.id === selected?.id ? "border-primary bg-recessed" : "border-transparent"}`} onClick={() => {
                    setActionError(null);
                    setParams({ tab: tab.key, id: item.id });
                    // The detail follows the list on narrow screens; reveal it when a row is opened.
                    if (window.matchMedia("(max-width: 767px)").matches) {
                      requestAnimationFrame(() => document.getElementById("notification-title")?.focus());
                    }
                  }}>
                    <span className="flex flex-wrap justify-between gap-1 text-ui-xs text-foreground-subtle"><span>{area(item)}</span><time dateTime={item.updatedAt}>{dateText(item.updatedAt)}</time></span>
                    <span className="mt-1 block text-ui font-semibold">{item.title}</span>
                    <span className="mt-1 block text-ui-sm text-foreground-subtle">{item.kind === "duplicates" && item.count !== undefined ? `${item.count} ${item.count === 1 ? "group" : "groups"} remaining` : item.history.at(-1)?.note ?? item.description}</span>
                  </button>
                </li>
              ))}
            </ul>
            {selected && <NotificationDetail key={`${selected.id}:${selected.version}`} item={selected} loading={loading} onChanged={setData} onError={setActionError} reload={reload} />}
          </div>
        </>
      )}
    </div>
  );
}

function NotificationDetail({ item, loading, onChanged, onError, reload }: { item: NotificationItem; loading: boolean; onChanged: (data: NotificationsResponse) => void; onError: (message: string | null) => void; reload: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  const open = item.state !== "resolved";
  const unavailable = busy || loading;
  const referLabel = item.referTo ? `Refer to ${roleName(item.referTo)}` : null;

  const submit = async (action: NotificationUpdate["action"]) => {
    if (unavailable) return;
    onError(null);
    try {
      if (action === "refer" && (!referLabel || !(await confirm({ title: `${referLabel}?`, facts: [item.title, "Everyone with access keeps their existing permissions. No money will move."], confirmLabel: referLabel, cancelLabel: "Keep as is", tone: "primary" })))) return;
      if (action === "resolve" && !(await confirm({ title: "Report the outcome?", facts: [item.title, note.trim(), "Harbour will mark this notification resolved for everyone."], confirmLabel: "Report outcome", cancelLabel: "Keep editing", tone: "primary" }))) return;
      if (action === "refund" && !(await confirm({ title: `Refund ${item.amount ?? "the payment"} in Stripe?`, facts: [item.title, item.stripeRef ?? null, "Return this payment to the original payment method. This does not change the subscription."], confirmLabel: "Confirm refund", cancelLabel: "Keep open", typeToConfirm: item.amount ?? item.stripeRef }))) return;
      setBusy(true);
      const update: NotificationUpdate = { id: item.id, version: item.version, action, ...(action === "progress" || action === "resolve" ? { note: note.trim() } : {}) };
      const response = await api<NotificationsResponse>("POST", "/api/notifications", update);
      onChanged(response);
    } catch (e) {
      onError(e instanceof Error ? e.message : "Couldn’t update the notification.");
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="min-w-0 self-start break-words rounded-(--radius-lg) border border-border bg-surface p-4 sm:p-6" aria-labelledby="notification-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`tag ${item.state === "resolved" ? "tag-good" : item.state === "attention" ? "tag-warn" : ""}`}>{TABS.find((t) => t.key === item.state)?.label}</span>
        <span className="text-ui-xs text-foreground-subtle">{area(item)} · <time dateTime={item.updatedAt}>{dateText(item.updatedAt)}</time></span>
      </div>
      <h2 id="notification-title" tabIndex={-1} className="mt-4 font-serif text-ui-section font-semibold">{item.title}</h2>
      <p className="mt-3 text-ui">{item.description}</p>
      {item.kind === "duplicates" ? (
        <>
          {item.count !== undefined && <p className="mt-4 rounded-(--radius-lg) border border-border bg-recessed p-4 font-semibold">{item.count} {item.count === 1 ? "group" : "groups"} remaining</p>}
          {open && <Link to="/duplicates" className="btn btn-primary mt-4">Open Resolve duplicates →</Link>}
        </>
      ) : (
        <>
          <dl className="mt-4 grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2 border-y border-border py-3 text-ui-sm">
            {item.amount && <><dt>Payment</dt><dd className="font-semibold">{item.amount}</dd></>}
            {item.stripeRef && <><dt>Stripe reference</dt><dd className="break-all mono">{item.stripeRef}</dd></>}
            <dt>Shared with</dt><dd>Membership Secretary, Treasurer and superadmins</dd>
            {item.referredTo && <><dt>Referred to</dt><dd>{roleName(item.referredTo)}</dd></>}
          </dl>
          <div className="mt-4 flex flex-wrap gap-2">
            {item.stripeUrl && <a href={item.stripeUrl} target="_blank" rel="noreferrer" className="btn btn-secondary">Open in Stripe ↗</a>}
            {open && item.canRefund === true && <button type="button" className="btn btn-primary" disabled={unavailable} onClick={() => void submit("refund")}>Refund {item.amount ?? "payment"} in Stripe…</button>}
            {open && item.canRefer === true && referLabel && <button type="button" className="btn btn-ghost" disabled={unavailable} onClick={() => void submit("refer")}>{referLabel}…</button>}
          </div>
          {open && item.canUpdate === true && (
            <div className="mt-5 space-y-2">
              <label htmlFor="notification-note" className="block text-ui-sm font-semibold">{item.state === "attention" ? "What have you done so far?" : "What happened next?"}</label>
              <textarea id="notification-note" className={`${inputCls} h-auto min-h-24 w-full`} maxLength={500} rows={3} value={note} onChange={(event) => setNote(event.target.value)} disabled={unavailable} />
              <p className="text-ui-xs text-foreground-subtle">Leave out account numbers and personal details.</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn btn-primary" disabled={unavailable || !note.trim()} onClick={() => void submit("progress")}>{item.state === "attention" ? "Mark underway" : "Save update"}</button>
                <button type="button" className="btn btn-ghost" disabled={unavailable || !note.trim()} onClick={() => void submit("resolve")}>Report outcome…</button>
              </div>
            </div>
          )}
          {item.history.length > 0 && (
            <section className="mt-6 border-t border-border pt-4" aria-label="Activity">
              <h3 className="text-ui font-semibold">Activity</h3>
              <ul className="divide-y divide-border">
                {[...item.history].reverse().map((entry, i) => (
                  <li key={`${entry.at}:${i}`} className="py-3">
                    <p className="text-ui-xs text-foreground-subtle">{entry.actorName ?? roleName(entry.role)} · <time dateTime={entry.at}>{dateText(entry.at)}</time></p>
                    <p className="mt-1 whitespace-pre-wrap text-ui-sm">{entry.note}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      {confirmDialog}
    </article>
  );
}
