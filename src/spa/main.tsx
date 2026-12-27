import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/shadcn-theme.css";
import { readBoot } from "./boot";
import { bootstrapSpa } from "./bootstrap";
import { takeFlash } from "./flash";
import { Layout } from "./Layout";
import { syncLocalePreference } from "./locale-sync";
import { DashboardPage } from "./pages";
import { Router, matchRoute, unauthenticatedRedirect, usePathname } from "./router";

const flash = takeFlash();

function App() {
  const boot = readBoot();
  const pathname = usePathname();
  const route = matchRoute(pathname);

  useEffect(() => {
    const redirect = unauthenticatedRedirect(boot.login, route);
    if (redirect !== null) window.location.replace(redirect);
  }, [boot.login, route.page]);

  return (
    <Layout boot={boot} pathname={pathname} flash={flash}>
      <Router>{(route) => <DashboardPage route={route} boot={boot} />}</Router>
    </Layout>
  );
}

// The active locale's copy must be registered before the first render: `t()`
// stays synchronous for every component because this await runs first.
const boot = readBoot();
void syncLocalePreference(boot).then((ready) => {
  if (!ready) return;
  void bootstrapSpa(document.getElementById("root"), boot.locale, "workspace", (root) => {
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
});
