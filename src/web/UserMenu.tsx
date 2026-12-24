// Takes the place of the window buttons in the browser's title bar.

import { useEffect, useState } from "react";
import { request, type User } from "./api";

export function UserMenu() {
  const [user, setUser] = useState<User | null>(null);
  useEffect(() => {
    void request<{ user: User }>("GET", "/me").then((me) => setUser(me.user));
  }, []);
  const item = "rounded-md px-2 py-1 text-[12px] font-medium text-muted hover:bg-hover hover:text-primary";

  return (
    <nav className="flex items-center gap-1 pr-2">
      {user?.is_admin && (
        <a href="#admin" className={item}>
          Admin
        </a>
      )}
      <a href="#account" className={`${item} max-w-[120px] truncate`}>
        {user?.username ?? "Account"}
      </a>
      <button
        type="button"
        className={item}
        onClick={() => void request("POST", "/logout", {}).then(() => location.reload())}
      >
        Sign out
      </button>
    </nav>
  );
}
