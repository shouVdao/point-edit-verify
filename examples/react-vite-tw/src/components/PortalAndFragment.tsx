import type { ReactNode } from "react";
import { createPortal } from "react-dom";

interface SectionFrameProps {
  title: string;
  subtitle: string;
  children: ReactNode;
}

export function SectionFrame({ title, subtitle, children }: SectionFrameProps) {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6 shadow-md">
      <header className="mb-4">
        <h3 className="text-lg font-semibold text-white">{title}</h3>
        <p className="mt-1 text-sm text-slate-400">{subtitle}</p>
      </header>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

export interface PortalAndFragmentProps {
  showPortal: boolean;
  onTogglePortal: () => void;
}

export function PortalAndFragment({
  showPortal,
  onTogglePortal,
}: PortalAndFragmentProps) {
  const portalTarget =
    typeof document !== "undefined" ? document.body : null;

  return (
    <SectionFrame
      title="Portal, Fragment & Custom Wrapper Probe"
      subtitle="Only native HTML elements are instrumented in development; SectionFrame and Fragments stay untouched while ownerChain preserves component hierarchy."
    >
      <>
        <p className="rounded-lg border border-slate-800 bg-slate-950/60 px-4 py-3 text-sm text-slate-300">
          Rendered inside a React Fragment wrapped by SectionFrame.
        </p>
        <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 px-4 py-3">
          <span className="text-sm text-slate-300">
            Floating document.body portal pill
          </span>
          <button
            type="button"
            onClick={onTogglePortal}
            className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100"
          >
            {showPortal ? "Hide Portal Pill" : "Show Portal Pill"}
          </button>
        </div>
      </>
      {showPortal && portalTarget
        ? createPortal(
            <aside className="fixed bottom-4 right-4 z-30 flex items-center gap-2 rounded-full border border-indigo-500/40 bg-slate-900/95 px-4 py-2 text-xs font-medium text-indigo-200 shadow-xl">
              <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
              <span className="tracking-wide">Point. Edit. Verify. Portal Active</span>
            </aside>,
            portalTarget
          )
        : null}
    </SectionFrame>
  );
}
