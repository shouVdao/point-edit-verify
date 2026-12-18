import { useCallback, useEffect, useState } from "react";
import type {
  DispatchOutboxResponse,
  NotificationRecord,
  OutboxMessage,
} from "../../../../shared/domain-types.js";
import {
  dispatchPendingNotifications,
  fetchNotifications,
  fetchOutbox,
} from "../api.js";

export interface NotificationsState {
  notifications: NotificationRecord[];
  outbox: OutboxMessage[];
  loading: boolean;
  dispatching: boolean;
  error: string | null;
  lastReport: DispatchOutboxResponse | null;
  reload: () => void;
  dispatch: () => Promise<DispatchOutboxResponse | null>;
}

export function useNotifications(): NotificationsState {
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [outbox, setOutbox] = useState<OutboxMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [dispatching, setDispatching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<DispatchOutboxResponse | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    Promise.all([fetchNotifications(), fetchOutbox()])
      .then(([notificationList, outboxList]) => {
        if (!cancelled) {
          setNotifications(notificationList);
          setOutbox(outboxList);
          setError(null);
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const reload = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  const dispatch = useCallback(async (): Promise<DispatchOutboxResponse | null> => {
    setDispatching(true);
    setError(null);
    try {
      const report = await dispatchPendingNotifications();
      setLastReport(report);
      const [notificationList, outboxList] = await Promise.all([
        fetchNotifications(),
        fetchOutbox(),
      ]);
      setNotifications(notificationList);
      setOutbox(outboxList);
      return report;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setDispatching(false);
    }
  }, []);

  return {
    notifications,
    outbox,
    loading,
    dispatching,
    error,
    lastReport,
    reload,
    dispatch,
  };
}
