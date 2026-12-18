import { useCallback, useEffect, useState } from "react";
import type { InventoryItem } from "../../../../shared/domain-types.js";
import { fetchInventory } from "../api.js";

export interface InventoryState {
  items: InventoryItem[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}

export function useInventory(): InventoryState {
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchInventory()
      .then((list) => {
        if (!cancelled) {
          setItems(list);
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

  return { items, loading, error, reload };
}
