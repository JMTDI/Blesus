// Sign in, create the first admin, or sign up.

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { request } from "../api";
import { Page } from "./Page";

export interface Status {
  setupNeeded: boolean;
  signupOpen: boolean;
  minPassword: number;
}

/** "#setup=CODE" and "#invite=CODE" links open the matching form. */
function fromLink(name: string): string {
  return new URLSearchParams(location.hash.slice(1)).get(name) ?? "";
}

export function Auth({ status }: { status: Status }) {
  const invite = fromLink("invite");
  const [mode, setMode] = useState<"login" | "signup" | "setup">(
    status.setupNeeded ? "setup" : invite ? "signup" : "login",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [setupCode, setSetupCode] = useState(fromLink("setup"));
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const body =
        mode === "setup"
          ? { code: setupCode, username, password }
          : mode === "signup"
            ? { username, password, invite: invite || undefined }
            : { username, password, code: needsCode ? code : undefined };
      const result = await request<{ needsCode?: boolean }>("POST", `/${mode}`, body);
      if (result.needsCode) {
        setNeedsCode(true);
        return;
      }
      history.replaceState(null, "", "/");
      location.reload();
    } catch (problem) {
      setError(String(problem));
    } finally {
      setBusy(false);
    }
  }

  const title = { login: "Sign in", signup: "Create your account", setup: "Create the admin account" }[mode];

  return (
    <Page title={title} narrow>
      <form onSubmit={submit} className="flex flex-col gap-4">
        {mode === "setup" && (
          <Field label="Setup code" hint="Printed in the server's log when it first starts.">
            <Input value={setupCode} onChange={(e) => setSetupCode(e.target.value)} required />
          </Field>
        )}
        <Field label="Username">
          <Input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            required
          />
        </Field>
        <Field label="Password" hint={mode === "login" ? undefined : `At least ${status.minPassword} characters.`}>
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            minLength={mode === "login" ? undefined : status.minPassword}
            required
          />
        </Field>
        {needsCode && (
          <Field label="Code from your authenticator app">
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
            />
          </Field>
        )}
        {error && <p className="text-[12.5px] text-[color:var(--color-danger)]">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy}>
          {title}
        </Button>
        {mode === "login" && status.signupOpen && (
          <Button variant="ghost" onClick={() => setMode("signup")}>
            Create an account
          </Button>
        )}
        {mode === "signup" && (
          <Button variant="ghost" onClick={() => setMode("login")}>
            I already have an account
          </Button>
        )}
      </form>
    </Page>
  );
}
