import { AppShell } from "./shared/layout/AppShell.js";
import { APP_ROUTES, resolveRoute } from "./routes.js";

export interface AppProps {
  /** Explicit pathname for server-side rendering and tests. */
  pathname?: string;
}

export function App({ pathname }: AppProps = {}) {
  const currentPath =
    pathname ?? (typeof window === "undefined" ? "/" : window.location.pathname);
  const route = resolveRoute(currentPath);
  return (
    <AppShell
      currentPath={route.path}
      navItems={APP_ROUTES.map(({ path, label }) => ({ path, label }))}
    >
      {route.element}
    </AppShell>
  );
}

export default App;
