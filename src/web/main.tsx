// The browser version starts here: sign in first, then the desktop's screens.

import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "@/styles/globals.css";
import { request, type User } from "./api";
import { Account } from "./pages/Account";
import { Admin } from "./pages/Admin";
import { Auth, type Status } from "./pages/Auth";
import { composeRememberedMailto, rememberMailto } from "./mailto";

function show(element: React.ReactNode) {
  ReactDOM.createRoot(document.getElementById("root")!).render(element);
}

/** Settings the screens keep in the browser belong to one user. */
function separateStorage(userId: number) {
  if (localStorage.getItem("blesus.web.user") !== String(userId)) {
    localStorage.clear();
    localStorage.setItem("blesus.web.user", String(userId));
  }
}

async function start() {
  // Links such as #invite=… or #admin start over, so no page carries state.
  window.addEventListener("hashchange", () => location.reload());
  rememberMailto();
  const me = await request<{ user: User }>("GET", "/me").catch(() => null);
  if (!me) {
    show(<Auth status={await request<Status>("GET", "/status")} />);
    return;
  }
  document.addEventListener("click", (event) => {
    const link = (event.target as HTMLElement).closest?.('a[href="/"]');
    if (link && location.hash) {
      event.preventDefault();
      location.hash = "";
    }
  });

  if (location.hash === "#account") return show(<Account />);
  if (location.hash === "#admin" && me.user.is_admin) return show(<Admin />);
  separateStorage(me.user.id);
  await import("@/main");
  composeRememberedMailto();
}

void start().catch((error) => {
  document.getElementById("root")!.textContent = `Blesus couldn't start: ${error}`;
});
