import type { NotificationRecord } from "../../../../shared/domain-types.js";

export interface NotificationListProps {
  notifications: readonly NotificationRecord[];
}

export function NotificationList({ notifications }: NotificationListProps) {
  if (notifications.length === 0) {
    return (
      <p
        data-testid="notification-list"
        className="rounded-xl border border-dashed border-slate-300 p-6 text-sm text-slate-500"
      >
        No notifications have been delivered yet.
      </p>
    );
  }
  return (
    <ul data-testid="notification-list" className="space-y-3">
      {notifications.map((notification) => (
        <li
          key={notification.notificationId}
          className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">{notification.title}</h3>
              <p className="mt-1 text-sm text-slate-600">{notification.body}</p>
            </div>
            <span className="rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-700">
              delivered
            </span>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
            <span className="font-mono">{notification.eventKey}</span>
            <span>topic: {notification.topic}</span>
            <span>{notification.createdAt}</span>
            <span className="font-mono">{notification.notificationId}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}
