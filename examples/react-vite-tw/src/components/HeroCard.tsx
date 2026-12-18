export interface HeroCardProps {
  onLaunch?: () => void;
}

export function HeroCard({ onLaunch }: HeroCardProps) {
  return (
    <section className="rounded-xl bg-slate-900 p-6 text-white shadow-lg">
      <p className="text-xs font-semibold uppercase tracking-widest text-indigo-400">
        Fast-Path Static Surface
      </p>
      <h2 className="text-xl md:text-2xl font-bold tracking-tight">
        Deterministic Visual Source Editing
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-300">
        Point at any native element, inspect its EditCapability, apply an exact UTF-16 sub-range
        patch, verify runtime deltas, and undo with hash-checked L1 safety.
      </p>
      <div
        className="mt-4 rounded-lg border border-slate-800 bg-slate-950/60 text-xs text-slate-300"
        style={{ padding: "16px", opacity: 1 }}
      >
        Static inline style probe container (padding + opacity literals).
      </div>
      <button
        type="button"
        onClick={onLaunch}
        className="mt-4 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white"
      >
        Launch Workspace
      </button>
    </section>
  );
}
