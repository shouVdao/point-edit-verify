import type { ReactNode } from "react";
import { CheckoutPage } from "./features/checkout/pages/CheckoutPage.js";
import { InventoryPage } from "./features/inventory/pages/InventoryPage.js";
import { BillingPage } from "./features/billing/pages/BillingPage.js";
import { RefundPage } from "./features/refund/pages/RefundPage.js";
import { NotificationsPage } from "./features/notifications/pages/NotificationsPage.js";

export interface AppRoute {
  path: string;
  label: string;
  element: ReactNode;
}

function OverviewPage() {
  const cards = [
    {
      href: "/checkout",
      title: "Checkout",
      body: "Review an order, place it, and inspect the payment receipt.",
    },
    {
      href: "/inventory",
      title: "Inventory",
      body: "See on-hand stock and per-SKU reservations in real time.",
    },
    {
      href: "/billing",
      title: "Billing",
      body: "Issue one invoice per order and inspect per-line fee rounding.",
    },
    {
      href: "/refunds",
      title: "Refunds",
      body: "Complete pending refunds and follow their status.",
    },
    {
      href: "/notifications",
      title: "Notifications",
      body: "Review delivered notifications and retry pending outbox entries.",
    },
  ];
  return (
    <div data-testid="overview-page" className="space-y-8">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600">
          Operations
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
          Commerce console
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-slate-600">
          A small, self-contained back office: orders and payments, stock reservations,
          invoices, refunds, and outbox-backed notifications. Data lives in memory and
          starts from a deterministic seed whenever the dev server starts.
        </p>
      </header>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((card) => (
          <a
            key={card.href}
            href={card.href}
            className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm transition hover:border-indigo-300 hover:shadow"
          >
            <h2 className="text-base font-semibold text-slate-900">{card.title}</h2>
            <p className="mt-1 text-sm text-slate-600">{card.body}</p>
            <p className="mt-3 text-sm font-medium text-indigo-600">Open {card.title} →</p>
          </a>
        ))}
      </div>
    </div>
  );
}

export const APP_ROUTES: AppRoute[] = [
  { path: "/", label: "Overview", element: <OverviewPage /> },
  { path: "/checkout", label: "Checkout", element: <CheckoutPage /> },
  { path: "/inventory", label: "Inventory", element: <InventoryPage /> },
  { path: "/billing", label: "Billing", element: <BillingPage /> },
  { path: "/refunds", label: "Refunds", element: <RefundPage /> },
  { path: "/notifications", label: "Notifications", element: <NotificationsPage /> },
];

export function resolveRoute(pathname: string): AppRoute {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return APP_ROUTES.find((route) => route.path === normalized) ?? APP_ROUTES[0]!;
}
