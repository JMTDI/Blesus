// Managing the server's users, sign-up and invites.

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { request, type User } from "../api";
import { Card, megabytes, Page, when } from "./Page";

interface Row {
  user: User;
  usedBytes: number;
}

interface Invite {
  id: string;
  note: string;
  expires_at: number;
}

interface Stats {
  version: string;
  uptimeSeconds: number;
  dataBytes: number;
  users: number;
}

export function Admin() {
  const [rows, setRows] = useState<Row[]>([]);
  const [signupOpen, setSignupOpen] = useState(false);
  const [quota, setQuota] = useState(2048);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [message, setMessage] = useState("");
  const [link, setLink] = useState("");
  const [note, setNote] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [makeAdmin, setMakeAdmin] = useState(false);
  const [mine, setMine] = useState("");

  const load = useCallback(async () => {
    const [users, settings, pending, server] = await Promise.all([
      request<Row[]>("GET", "/admin/users"),
      request<{ signupOpen: boolean; defaultQuotaMb: number }>("GET", "/admin/settings"),
      request<Invite[]>("GET", "/admin/invites"),
      request<Stats>("GET", "/admin/stats"),
    ]);
    setRows(users);
    setSignupOpen(settings.signupOpen);
    setQuota(settings.defaultQuotaMb);
    setInvites(pending);
    setStats(server);
  }, []);

  useEffect(() => void load().catch((e) => setMessage(String(e))), [load]);

  async function act(work: () => Promise<unknown>, done = "") {
    setMessage("");
    try {
      await work();
      setMessage(done);
      await load();
    } catch (e) {
      setMessage(String(e));
    }
  }

  const change = (id: number, body: object, done = "Saved.") =>
    act(() => request("POST", `/admin/users/${id}`, { ...body, adminPassword: mine }), done);

  function addUser(event: FormEvent) {
    event.preventDefault();
    void act(async () => {
      await request("POST", "/admin/users", { username, password, isAdmin: makeAdmin, adminPassword: mine });
      setUsername("");
      setPassword("");
      setMakeAdmin(false);
    }, "Account created.");
  }

  function invite(event: FormEvent) {
    event.preventDefault();
    void act(async () => {
      const { code } = await request<{ code: string }>("POST", "/admin/invites", { note, days: 7, adminPassword: mine });
      setLink(`${location.origin}/#invite=${code}`);
      setNote("");
    });
  }

  function resetPassword(user: User) {
    const next = window.prompt(`New password for ${user.username} (at least 10 characters):`);
    if (next) void change(user.id, { password: next }, "Password changed and their devices signed out.");
  }

  function setUserQuota(user: User) {
    const next = Number(window.prompt(`Storage for ${user.username} in MB:`, String(user.quota_mb)));
    if (next >= 50) void change(user.id, { quotaMb: next });
  }

  function remove(user: User) {
    if (window.confirm(`Delete ${user.username} and everything stored for them? This can't be undone.`)) {
      void act(() => request("DELETE", `/admin/users/${user.id}`, { adminPassword: mine }), "Account deleted.");
    }
  }

  return (
    <Page title="Admin">
      {message && <p className="text-[13px] text-secondary">{message}</p>}

      <Card title="Your password">
        <Field label="Asked for before inviting, adding or changing accounts, opening sign-up or changing storage">
          <Input type="password" value={mine} onChange={(e) => setMine(e.target.value)} autoComplete="current-password" />
        </Field>
      </Card>

      <Card title="Sign-up">
        <label className="flex items-center gap-2 text-[13px] text-primary">
          <input
            type="checkbox"
            checked={signupOpen}
            onChange={(e) => {
              const open = e.target.checked;
              setSignupOpen(open);
              void act(() =>
                request("POST", "/admin/settings", { signupOpen: open, adminPassword: mine }).catch((error) => {
                  setSignupOpen(!open);
                  throw error;
                }),
              );
            }}
          />
          Anyone can create an account
        </label>
        <p className="text-[12px] text-muted">When off, people need an invite link or an account you create.</p>
        <form onSubmit={invite} className="flex flex-wrap items-end gap-3">
          <Field label="Invite for (optional)">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={100} />
          </Field>
          <Button type="submit">Make invite link</Button>
        </form>
        {link && (
          <div className="flex flex-wrap items-center gap-2">
            <code className="text-[12px] text-primary break-all">{link}</code>
            <Button size="sm" onClick={() => void navigator.clipboard.writeText(link)}>
              Copy
            </Button>
            <span className="text-[12px] text-muted">Works once, for 7 days.</span>
          </div>
        )}
        {invites.map((pending) => (
          <div key={pending.id} className="flex items-center justify-between gap-3 text-[12.5px] text-secondary">
            <span>
              {pending.note || "Unused invite"} · expires {when(pending.expires_at)}
            </span>
            <Button size="sm" variant="ghost" onClick={() => void act(() => request("DELETE", `/admin/invites/${pending.id}`))}>
              Cancel
            </Button>
          </div>
        ))}
      </Card>

      <Card title="New account">
        <form onSubmit={addUser} className="flex flex-wrap items-end gap-3">
          <Field label="Username">
            <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" required />
          </Field>
          <Field label="Password">
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              minLength={10}
              required
            />
          </Field>
          <label className="flex items-center gap-2 h-9 text-[13px] text-primary">
            <input type="checkbox" checked={makeAdmin} onChange={(e) => setMakeAdmin(e.target.checked)} />
            Admin
          </label>
          <Button type="submit" variant="primary">
            Create
          </Button>
        </form>
      </Card>

      <Card title="Accounts">
        {rows.map(({ user, usedBytes }) => (
          <div key={user.id} className="flex flex-col gap-2 border-b border-soft pb-3 last:border-0 last:pb-0">
            <p className="text-[13px] text-primary">
              <strong>{user.username}</strong>
              {user.is_admin && <span className="ml-2 text-[11px] text-muted">admin</span>}
              {user.disabled && <span className="ml-2 text-[11px] text-[color:var(--color-danger)]">disabled</span>}
              {user.totp_enabled && <span className="ml-2 text-[11px] text-muted">two-step</span>}
              <span className="block text-[12px] text-muted">
                {megabytes(usedBytes)} of {megabytes(user.quota_mb * 1024 ** 2)} · last seen {when(user.last_seen)}
              </span>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void change(user.id, { isAdmin: !user.is_admin })}>
                {user.is_admin ? "Remove admin" : "Make admin"}
              </Button>
              <Button size="sm" onClick={() => void change(user.id, { disabled: !user.disabled })}>
                {user.disabled ? "Enable" : "Disable"}
              </Button>
              <Button size="sm" onClick={() => resetPassword(user)}>
                Reset password
              </Button>
              <Button size="sm" onClick={() => setUserQuota(user)}>
                Storage
              </Button>
              {user.totp_enabled && (
                <Button size="sm" onClick={() => void change(user.id, { resetTotp: true }, "Two-step turned off.")}>
                  Reset two-step
                </Button>
              )}
              <Button size="sm" onClick={() => void change(user.id, { signOut: true }, "Signed out everywhere.")}>
                Sign out
              </Button>
              <Button size="sm" variant="danger" onClick={() => remove(user)}>
                Delete
              </Button>
            </div>
          </div>
        ))}
      </Card>

      <Card title="Server">
        <Field label="Storage for new accounts (MB)">
          <div className="flex gap-2">
            <Input type="number" min={50} value={quota} onChange={(e) => setQuota(Number(e.target.value))} />
            <Button
              onClick={() =>
                void act(() => request("POST", "/admin/settings", { defaultQuotaMb: quota, adminPassword: mine }), "Saved.")
              }
            >
              Save
            </Button>
          </div>
        </Field>
        {stats && (
          <p className="text-[12.5px] text-muted">
            Blesus server {stats.version} · {stats.users} accounts · {megabytes(stats.dataBytes)} stored · up{" "}
            {Math.floor(stats.uptimeSeconds / 3600)} h
          </p>
        )}
      </Card>
    </Page>
  );
}
