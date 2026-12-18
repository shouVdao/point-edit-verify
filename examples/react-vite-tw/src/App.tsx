import { useState } from "react";
import { DynamicBoundaryCard } from "./components/DynamicBoundaryCard.js";
import { HeroCard } from "./components/HeroCard.js";
import { PortalAndFragment } from "./components/PortalAndFragment.js";
import { SharedList } from "./components/SharedList.js";
import { UnicodeCrlfCard } from "./components/UnicodeCrlfCard.js";

export function App() {
  const [lightSurface, setLightSurface] = useState(false);
  const [active, setActive] = useState(true);
  const [count, setCount] = useState(3);
  const [showPortal, setShowPortal] = useState(true);

  return (
    <div
      className={
        lightSurface
          ? "min-h-screen bg-slate-100 text-slate-900 transition-colors"
          : "min-h-screen bg-slate-950 text-slate-100 transition-colors"
      }
    >
      <main className="mx-auto max-w-5xl px-6 py-10">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/70 pb-6">
          <div>
            <p className="text-xs font-semibold uppercase tracking-widest text-indigo-400">
              Point. Edit. Verify. v0.1 Probe Application
            </p>
            <h1 className="mt-1 text-2xl md:text-3xl font-bold tracking-tight">
              React 19 + Vite 8 + Tailwind CSS v4
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              Interactive fixture covering static fast-path edits, shared .map() sources, portals,
              Unicode/CRLF anchors, and honest dynamic boundaries.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setLightSurface((prev) => !prev)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200"
            >
              {lightSurface ? "Dark Surface" : "Light Surface"}
            </button>
            <span className="rounded-lg bg-indigo-500/15 px-3 py-1.5 font-mono text-xs text-indigo-300">
              launches: {count}
            </span>
          </div>
        </header>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <HeroCard onLaunch={() => setCount((prev) => prev + 1)} />
          <SharedList />
          <PortalAndFragment
            showPortal={showPortal}
            onTogglePortal={() => setShowPortal((prev) => !prev)}
          />
          <UnicodeCrlfCard />
          <div className="lg:col-span-2">
            <DynamicBoundaryCard
              active={active}
              count={count}
              onToggleActive={() => setActive((prev) => !prev)}
              onIncrement={() => setCount((prev) => prev + 1)}
            />
          </div>
        </div>
      </main>
    </div>
  );
}
