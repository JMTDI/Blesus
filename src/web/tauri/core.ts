// Stands in for @tauri-apps/api/core: commands go to the server, except the
// few that only make sense in the browser itself.

import { useLockStore } from "@/lib/appLock";
import type { MailTarget } from "@/lib/ipc";
import { download, request } from "../api";
import { pushOn } from "../push";
import { emit } from "./event";
import icon from "../../../src-tauri/icons/128x128.png";

type Args = Record<string, unknown>;

const server = <T>(command: string, args: Args = {}) =>
  request<T>("POST", `/invoke/${encodeURIComponent(command)}`, args);

// Screens often ask the database the same thing at once; one trip answers all.
const asking = new Map<string, Promise<unknown>>();

// Account rows are read before nearly everything done with mail, and seldom
// change, so they're kept until written to. The age limit and the refocus
// cover changes made on another device.
const kept = new Map<string, { rows: unknown; at: number }>();
const KEEP_MS = 60_000;
let writes = 0;
document.addEventListener("visibilitychange", () => kept.clear());

/** Reads of the accounts table and nothing else. */
const onlyAccounts = (sql: string) =>
  /^\s*SELECT\b(?:(?!\bFROM\b)[\s\S])*\bFROM\s+accounts\b(?![\s\S]*\b(?:FROM|JOIN)\b)/i.test(sql);

function query<T>(command: string, args: Args): Promise<T> {
  if (command === "plugin:sql|execute") {
    asking.clear();
    if (!/\baccounts\b/i.test(String(args.query))) return server<T>(command, args);
    const forget = () => {
      writes++;
      kept.clear();
    };
    forget();
    return server<T>(command, args).finally(forget);
  }
  if (command !== "plugin:sql|select") return server<T>(command, args);
  const key = JSON.stringify([args.query, args.values]);
  const have = kept.get(key);
  if (have && Date.now() - have.at < KEEP_MS) return Promise.resolve(structuredClone(have.rows) as T);
  const waiting = asking.get(key) as Promise<T> | undefined;
  // A copy each, as if each had asked.
  if (waiting) return waiting.then((rows) => structuredClone(rows));
  const before = writes;
  const keep = onlyAccounts(String(args.query));
  const answer: Promise<T> = server<T>(command, args)
    .then((rows) => {
      if (!keep || writes !== before) return rows;
      kept.set(key, { rows, at: Date.now() });
      return structuredClone(rows);
    })
    .finally(() => asking.get(key) === answer && asking.delete(key));
  asking.set(key, answer);
  return answer;
}

interface Mail {
  title: string;
  body: string;
  code?: string;
  open: MailTarget;
}

function notify({ title, body, code, open }: Mail): boolean {
  // The server's push already tells this device about new mail in an inbox.
  if (pushOn() && open.folderPath.toUpperCase() === "INBOX") return true;
  if (!("Notification" in window) || Notification.permission !== "granted") return false;
  // Behind the lock, only that something arrived.
  const locked = useLockStore.getState().locked;
  let note: Notification;
  try {
    // The tag keeps two open tabs from each showing one.
    const tag = open.uid ? `${open.accountId}:${open.uid}` : undefined;
    note = new Notification(locked ? "New email" : title, {
      body: locked ? "Unlock Blesus to read it" : code ? `${body} · click to copy` : body,
      icon,
      tag,
    });
  } catch {
    return false; // Android's browsers only allow these from a service worker.
  }
  note.onclick = () => {
    window.focus();
    if (code && !useLockStore.getState().locked) void navigator.clipboard.writeText(code).catch(() => {});
    void emit("open-mail", open);
    note.close();
  };
  return true;
}

function fromBase64(data: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

export async function invoke<T>(command: string, args: Args = {}): Promise<T> {
  switch (command) {
    // The server's answer is always the same, so startup needn't wait for it.
    case "get_database_url":
    case "plugin:sql|load":
      return "sqlite:server" as T;
    case "notify_mail":
      return notify(args.mail as Mail) as T;
    case "window_set_unread_badge": {
      const count = args.count as number;
      document.title = count > 0 ? `(${count}) Blesus` : "Blesus";
      return undefined as T;
    }
    case "app_quit":
      await request("POST", "/logout", {});
      location.reload();
      return undefined as T;
    case "imap_save_attachment": {
      const destination = args.destPath as string;
      if (!destination.startsWith("download:")) break;
      const { destPath: _, ...rest } = args;
      const data = await server<string>("imap_load_attachment_b64", rest);
      download(destination, fromBase64(data));
      return undefined as T;
    }
    case "backup_write_file": {
      const path = args.path as string;
      if (!path.startsWith("download:")) break;
      download(path, args.contents as string);
      return undefined as T;
    }
    case "backup_seal":
      try {
        return await server<T>(command, args);
      } catch (error) {
        if (error !== "confirm-password") throw error;
        const confirm = window.prompt(
          "This backup will include your email passwords. Enter your Blesus password to continue.",
        );
        if (!confirm) throw "Export cancelled.";
        return server<T>(command, { ...args, confirm }).catch((e) => {
          throw e === "confirm-password" ? "That password isn't right." : e;
        });
      }
  }
  return query<T>(command, args);
}

export function convertFileSrc(path: string): string {
  return path;
}
