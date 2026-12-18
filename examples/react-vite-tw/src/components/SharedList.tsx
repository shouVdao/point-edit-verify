interface ProbeItem {
  readonly id: string;
  readonly label: string;
  readonly status: string;
}

const SHARED_PROBE_ITEMS: readonly ProbeItem[] = [
  {
    id: "anchor-utf16",
    label: "UTF-16 SourceAnchor Exact Span",
    status: "Verified",
  },
  {
    id: "journal-l1",
    label: "L1 Pre-Image Conflict-Safe Undo",
    status: "Active",
  },
  {
    id: "verifier-diff",
    label: "Per-changeId Baseline Diffing",
    status: "Monitoring",
  },
];

export function SharedList() {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6 shadow-md">
      <div className="mb-4 flex items-center justify-between">
        <h3 className="text-lg font-semibold text-white">
          Shared-Source .map() Probe
        </h3>
        <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-300">
          3 observed instances
        </span>
      </div>
      <p className="mb-4 text-sm text-slate-400">
        Every list row renders from the same native JSX source node. Fast-path edits must confirm
        shared-source scope before writing to disk.
      </p>
      <ul className="space-y-2">
        {SHARED_PROBE_ITEMS.map((item) => (
          <li
            key={item.id}
            className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-4 py-3"
          >
            <span className="text-sm font-medium text-slate-100">
              {item.label}
            </span>
            <span className="rounded-md bg-slate-800 px-2 py-0.5 text-xs font-mono text-indigo-300">
              {item.status}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
