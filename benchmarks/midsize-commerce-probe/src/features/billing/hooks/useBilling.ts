import { useCallback, useEffect, useState } from "react";
import type { Invoice, IssueInvoiceResponse } from "../../../../shared/domain-types.js";
import { fetchInvoices, issueInvoice as postInvoice } from "../api.js";

export interface BillingState {
  invoices: Invoice[];
  loading: boolean;
  issuing: boolean;
  error: string | null;
  reload: () => void;
  issue: (orderId: string) => Promise<IssueInvoiceResponse | null>;
}

export function useBilling(): BillingState {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [issuing, setIssuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchInvoices()
      .then((list) => {
        if (!cancelled) {
          setInvoices(list);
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

  const issue = useCallback(async (orderId: string): Promise<IssueInvoiceResponse | null> => {
    setIssuing(true);
    setError(null);
    try {
      const result = await postInvoice(orderId);
      setInvoices((previous) =>
        previous.some((invoice) => invoice.invoiceId === result.invoice.invoiceId)
          ? previous
          : [...previous, result.invoice]
      );
      return result;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setIssuing(false);
    }
  }, []);

  return { invoices, loading, issuing, error, reload, issue };
}
