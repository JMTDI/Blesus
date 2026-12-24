// The signed-in user's own settings on the server.

import { useCallback, useEffect, useState, type FormEvent } from "react";
import QRCode from "qrcode";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { isPhone } from "@/lib/phone";
import { request, type User } from "../api";
import { canHandleMailto, registerMailto } from "../mailto";
import { Card, megabytes, Page, when } from "./Page";

interface Session {
  created_at: number;
  ip: string;
  agent: string;
  current: boolean;
}

export function Account() {
  const [user, setUser] = useState<User | null>(null);
  const [used, setUsed] = useState(0);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [message, setMessage] = useState("");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [totpPassword, setTotpPassword] = useState("");
  const [enrol, setEnrol] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState("");
  const [notifications, setNotifications] = useState(
    "Notification" in window ? Notification.permission : "denied",
  );

  const load = useCallback(async () => {
    const me = await request<{ user: User; usedBytes: number }>("GET", "/me");
    setUser(me.user);
    setUsed(me.usedBytes);
    setSessions(await request("GET", "/me/sessions"));
  }, []);

  useEffect(() => void load().catch((e) => setMessage(String(e))), [load]);

  async function act(work: () => Promise<unknown>, done: string) {
    setMessage("");
    try {
      await work();
      setMessage(done);
      await load();
    } catch (e) {
      setMessage(String(e));
    }
  }

  function changePassword(event: FormEvent) {
    event.preventDefault();
    void act(async () => {
      await request("POST", "/me/password", { current, new: next });
      setCurrent("");
      setNext("");
    }, "Password changed. Other devices were signed out.");
  }

  function startTotp(event: FormEvent) {
    event.preventDefault();
    void act(async () => {
      const { secret, url } = await request<{ secret: string; url: string }>("POST", "/me/totp/setup", {
        password: totpPassword,
      });
      setEnrol({ secret, qr: await QRCode.toDataURL(url, { margin: 1, width: 200 }) });
      setTotpPassword("");
    }, "Scan the code, then enter the six digits.");
  }

  function confirmTotp(event: FormEvent) {
    event.preventDefault();
    void act(async () => {
      await request("POST", "/me/totp/confirm", { code });
      setEnrol(null);
      setCode("");
    }, "Two-step sign-in is on.");
  }

  if (!user) return <Page title="Account">{message}</Page>;

  return (
    <Page title="Account">
      {message && <p className="text-[13px] text-secondary">{message}</p>}

      <Card title={user.username}>
        <p className="text-[13px] text-secondary">
          Using {megabytes(used)} of {megabytes(user.quota_mb * 1024 ** 2)}.
        </p>
        {/* Phone browsers can't show notifications from a page. */}
        {!isPhone() && "Notification" in window && notifications !== "granted" && (
          <div>
            <Button onClick={() => void Notification.requestPermission().then(setNotifications)}>
              Turn on notifications
            </Button>
          </div>
        )}
        {!isPhone() && notifications === "denied" && (
          <p className="text-[12px] text-muted">This browser is blocking notifications for this site.</p>
        )}
      </Card>

      <Card title="Email links">
        {canHandleMailto() && !isPhone() ? (
          <>
            <p className="text-[13px] text-secondary">
              Open Blesus when you click an email address on any website. Your browser asks you to allow it.
            </p>
            <div>
              <Button onClick={() => registerMailto()}>Use Blesus for email links</Button>
            </div>
          </>
        ) : (
          <p className="text-[13px] text-secondary">
            This browser can't send email links from other websites to Blesus. Use Chrome, Edge or Firefox on a
            computer.
          </p>
        )}
      </Card>

      <Card title="Password">
        <form onSubmit={changePassword} className="flex flex-wrap items-end gap-3">
          <Field label="Current">
            <Input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
          </Field>
          <Field label="New">
            <Input type="password" value={next} onChange={(e) => setNext(e.target.value)} minLength={10} required />
          </Field>
          <Button type="submit">Change</Button>
        </form>
      </Card>

      <Card title="Two-step sign-in">
        {user.totp_enabled ? (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void act(async () => {
                await request("POST", "/me/totp/disable", { password: totpPassword });
                setTotpPassword("");
              }, "Two-step sign-in is off.");
            }}
          >
            <Field label="Password">
              <Input type="password" value={totpPassword} onChange={(e) => setTotpPassword(e.target.value)} required />
            </Field>
            <Button type="submit" variant="danger">
              Turn off
            </Button>
          </form>
        ) : enrol ? (
          <form onSubmit={confirmTotp} className="flex flex-col gap-3 items-start">
            <img src={enrol.qr} alt="QR code for your authenticator app" className="rounded-lg" />
            <p className="text-[12px] text-muted break-all">Or type this into the app: {enrol.secret}</p>
            <Field label="Six digits">
              <Input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" required />
            </Field>
            <Button type="submit" variant="primary">
              Turn on
            </Button>
          </form>
        ) : (
          <form onSubmit={startTotp} className="flex flex-wrap items-end gap-3">
            <Field label="Password">
              <Input type="password" value={totpPassword} onChange={(e) => setTotpPassword(e.target.value)} required />
            </Field>
            <Button type="submit">Set up</Button>
          </form>
        )}
        <p className="text-[12px] text-muted">
          A code from an app such as Google Authenticator, on top of your password.
        </p>
      </Card>

      <Card title="Signed-in devices">
        {sessions.map((session, i) => (
          <p key={i} className="text-[12.5px] text-secondary">
            {session.current ? "This device · " : ""}
            {session.ip} · since {when(session.created_at)}
            <span className="block text-muted truncate">{session.agent}</span>
          </p>
        ))}
        {sessions.length > 1 && (
          <div>
            <Button onClick={() => void act(() => request("POST", "/me/sessions/end-others", {}), "Signed out.")}>
              Sign out other devices
            </Button>
          </div>
        )}
      </Card>
    </Page>
  );
}
