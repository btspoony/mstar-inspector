import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "./styles/fonts.css";
import "./styles/tokens.css";
import "./styles/shadcn-theme.css";
import { readBoot } from "./boot";
import { bootstrapSpa } from "./bootstrap";
import { takeFlash } from "./flash";
import { Layout } from "./Layout";
import { DashboardPage } from "./pages";
import { Router, matchRoute, usePathname } from "./router";

const flash = takeFlash();

function App() {
  const boot = readBoot();
  const pathname = usePathname();
  const route = matchRoute(pathname);

  useEffect(() => {
    if (!boot.login && route.page !== "login" && route.page !== "home") {
      window.location.replace("/dashboard/login");
    }
  }, [boot.login, route.page]);

  return (
    <Layout boot={boot} pathname={pathname} flash={flash}>
      <Router>{(route) => <DashboardPage route={route} boot={boot} />}</Router>
    </Layout>
  );
}

// The active locale's copy must be registered before the first render: `t()`
// stays synchronous for every component because this await runs first.
void bootstrapSpa(
  document.getElementById("root"),
  readBoot().locale,
  "workspace",
  (root) => {
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  },
);
