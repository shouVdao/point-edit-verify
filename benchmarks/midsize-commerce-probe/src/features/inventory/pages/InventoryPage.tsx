import { useInventory } from "../hooks/useInventory.js";
import { InventoryTable } from "../components/InventoryTable.js";

export function InventoryPage() {
  const { items, loading, error, reload } = useInventory();
  const totalUnits = items.reduce((total, item) => total + item.stock, 0);
  const lowStock = items.filter((item) => item.stock <= 5).length;
  return (
    <div data-testid="inventory-page" className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600">
            Inventory
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Stock on hand
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            On-hand units after reservations. Reserved units are returned by completed
            refunds and never deducted twice for the same order line.
          </p>
        </div>
        <button
          type="button"
          onClick={reload}
          className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Refresh
        </button>
      </header>

      <dl className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">SKUs</dt>
          <dd className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{items.length}</dd>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Units on hand</dt>
          <dd className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{totalUnits}</dd>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <dt className="text-xs font-semibold uppercase tracking-wide text-slate-500">Low stock SKUs</dt>
          <dd className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{lowStock}</dd>
        </div>
      </dl>

      {error ? (
        <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {error}
        </p>
      ) : null}
      {loading ? <p className="text-sm text-slate-500">Loading inventory…</p> : null}
      {!loading ? <InventoryTable items={items} /> : null}
    </div>
  );
}
