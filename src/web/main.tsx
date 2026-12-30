// The browser version starts here: sign in first, then the desktop's screens.

import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "@/styles/globals.css";
import { request, type User } from "./api";
import { installLongPress } from "./longPress";
import { Account } from "./pages/Account";
import { Admin } from "./pages/Admin";
import { Auth, type Status } from "./pages/Auth";
import { composeRememberedMailto, rememberMailto } from "./mailto";
import { rememberTarget, startNotifications } from "./push";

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
  let mailboxUp = false;
  // Links such as #invite=… or #admin start over, so no page carries state.
  // An email link tapped in the mailbox just opens the composer.
  window.addEventListener("hashchange", () => {
    if (!mailboxUp || !location.hash.startsWith("#mailto=")) return location.reload();
    rememberMailto();
    composeRememberedMailto();
  });
  rememberMailto();
  rememberTarget();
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

  // First: the lock is read as its code loads, and must be this user's.
  separateStorage(me.user.id);
  (await import("@/lib/appLock")).reloadLock();
  const page = location.hash === "#account" ? <Account /> : location.hash === "#admin" && me.user.is_admin && <Admin />;
  if (page) {
    const { LockGate } = await import("./LockGate");
    return show(<LockGate>{page}</LockGate>);
  }
  await import("@/main");
  mailboxUp = true;
  installLongPress();
  composeRememberedMailto();
  startNotifications();
}

void start().catch((error) => {
  document.getElementById("root")!.textContent = `Blesus couldn't start: ${error}`;
});
