import type { ReactNode } from "react";

export interface NavItem {
  path: string;
  label: string;
}

export interface AppShellProps {
  currentPath: string;
  navItems: readonly NavItem[];
  children: ReactNode;
}

export function AppShell({ currentPath, navItems, children }: AppShellProps) {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <a href="/" className="text-lg font-semibold tracking-tight text-slate-900">
            Northwind Commerce
          </a>
          <nav aria-label="Primary" className="flex flex-wrap items-center gap-1 text-sm">
            {navItems.map((item) => {
              const active = item.path === currentPath;
              return (
                <a
                  key={item.path}
                  href={item.path}
                  aria-current={active ? "page" : undefined}
                  className={
                    active
                      ? "rounded-md bg-slate-900 px-3 py-1.5 font-medium text-white"
                      : "rounded-md px-3 py-1.5 font-medium text-slate-600 hover:bg-slate-100"
                  }
                >
                  {item.label}
                </a>
              );
            })}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-6 py-8">{children}</main>
      <footer className="mx-auto max-w-6xl px-6 pb-8 text-xs text-slate-500">
        Internal operations console · deterministic demo data
      </footer>
    </div>
  );
}
