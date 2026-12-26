// The account and admin pages aren't part of the mailbox, so they need the app
// lock put in front of them too.

import { useEffect } from "react";
import { LockScreen } from "@/components/lock/LockScreen";
import { startAutoLock, useLockStore } from "@/lib/appLock";

export function LockGate({ children }: { children: React.ReactNode }) {
  const locked = useLockStore((s) => s.locked);
  useEffect(() => startAutoLock(), []);
  return locked ? <LockScreen /> : children;
}
