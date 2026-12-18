import type { InventoryItem } from "../../../../shared/domain-types.js";

export interface InventoryTableProps {
  items: readonly InventoryItem[];
}

function stockBadge(stock: number): { label: string; className: string } {
  if (stock <= 0) {
    return { label: "Out of stock", className: "bg-rose-100 text-rose-700" };
  }
  if (stock <= 5) {
    return { label: "Low stock", className: "bg-amber-100 text-amber-800" };
  }
  return { label: "In stock", className: "bg-emerald-100 text-emerald-700" };
}

export function InventoryTable({ items }: InventoryTableProps) {
  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      <table data-testid="inventory-table" className="min-w-full divide-y divide-slate-200 text-sm">
        <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th scope="col" className="px-5 py-3 font-semibold">SKU</th>
            <th scope="col" className="px-5 py-3 font-semibold">Product</th>
            <th scope="col" className="px-5 py-3 text-right font-semibold">On hand</th>
            <th scope="col" className="px-5 py-3 font-semibold">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {items.map((item) => {
            const badge = stockBadge(item.stock);
            return (
              <tr key={item.sku} className="hover:bg-slate-50">
                <td className="px-5 py-3 font-mono text-xs text-slate-700">{item.sku}</td>
                <td className="px-5 py-3 font-medium text-slate-900">{item.name}</td>
                <td className="px-5 py-3 text-right tabular-nums text-slate-900">
                  {item.stock}
                </td>
                <td className="px-5 py-3">
                  <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${badge.className}`}>
                    {badge.label}
                  </span>
                </td>
              </tr>
            );
          })}
          {items.length === 0 ? (
            <tr>
              <td colSpan={4} className="px-5 py-8 text-center text-slate-500">
                No inventory items are tracked yet.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
