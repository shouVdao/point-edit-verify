import { useNotifications } from "../hooks/useNotifications.js";
import { NotificationList } from "../components/NotificationList.js";

export function NotificationsPage() {
  const {
    notifications,
    outbox,
    loading,
    dispatching,
    error,
    lastReport,
    reload,
    dispatch,
  } = useNotifications();
  const pending = outbox.filter((message) => message.status === "PENDING");

  return (
    <div data-testid="notifications-page" className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600">
            Notifications
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Outbox &amp; notifications
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-slate-500">
            Notifications are queued in the transactional outbox, delivered at least once,
            and deduplicated by event key. Pending rows can be retried at any time.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={reload}
            className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            Refresh
          </button>
          <button
            type="button"
            data-testid="dispatch-outbox-button"
            onClick={() => {
              void dispatch();
            }}
            disabled={dispatching}
            className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {dispatching ? "Dispatching…" : "Dispatch pending"}
          </button>
        </div>
      </header>

      {lastReport ? (
        <p role="status" className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-800">
          Dispatch attempt: {lastReport.attempted} attempted, {lastReport.delivered} delivered,{" "}
          {lastReport.failed} failed.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </p>
      ) : null}
      {loading ? <p className="text-sm text-slate-500">Loading notifications…</p> : null}

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
          Outbox · {pending.length} pending of {outbox.length}
        </h2>
        {outbox.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-300 p-6 text-sm text-slate-500">
            The outbox is empty.
          </p>
        ) : (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="min-w-full divide-y divide-slate-200 text-sm">
              <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold">Event key</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Topic</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                  <th scope="col" className="px-4 py-3 text-right font-semibold">Attempts</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {outbox.map((message) => (
                  <tr key={message.id}>
                    <td className="px-4 py-3 font-mono text-xs text-slate-700">
                      {message.eventKey}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{message.topic}</td>
                    <td className="px-4 py-3">
                      <span
                        className={
                          message.status === "DELIVERED"
                            ? "rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-700"
                            : "rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-800"
                        }
                      >
                        {message.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-slate-700">
                      {message.attempts}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
          Delivered notifications · {notifications.length}
        </h2>
        <NotificationList notifications={notifications} />
      </section>
    </div>
  );
}
