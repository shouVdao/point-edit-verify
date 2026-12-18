import type { ButtonHTMLAttributes } from "react";

function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

function SpreadButton(props: ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props}>Spread Button</button>;
}

export interface DynamicBoundaryCardProps {
  active: boolean;
  count: number;
  onToggleActive: () => void;
  onIncrement: () => void;
}

export function DynamicBoundaryCard({
  active,
  count,
  onToggleActive,
  onIncrement,
}: DynamicBoundaryCardProps) {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6 shadow-md">
      <div className="mb-4">
        <h3 className="text-lg font-semibold text-white">
          Honest v0.1 Dynamic Boundaries
        </h3>
        <p className="mt-1 text-sm text-slate-400">
          Dynamic expressions, custom helpers, spread props, and interpolated text refuse
          heuristic fast-path edits and recommend Agent handoff.
        </p>
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <div
            className={
              active
                ? "bg-emerald-600 text-white"
                : "bg-slate-200 text-slate-900"
            }
          >
            Ternary className target
          </div>
          <button
            type="button"
            onClick={onToggleActive}
            className="rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200"
          >
            Toggle Active
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <span className={cn("px-3 py-1", active && "font-semibold")}>
            Custom cn() helper target
          </span>
          <SpreadButton
            type="button"
            onClick={onIncrement}
            className="rounded-md bg-indigo-500/20 px-3 py-1 text-xs font-medium text-indigo-200"
          />
        </div>

        <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <span className="font-mono text-sm text-amber-300">
            {count} items
          </span>
          <button
            type="button"
            onClick={onIncrement}
            className="rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200"
          >
            Increment Count
          </button>
        </div>
      </div>
    </section>
  );
}
