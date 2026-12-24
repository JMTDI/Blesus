// Talking to the Blesus server.

export interface User {
  id: number;
  username: string;
  is_admin: boolean;
  disabled: boolean;
  totp_enabled: boolean;
  quota_mb: number;
  created_at: number;
  last_seen: number | null;
}

/** Thrown as a plain string, the way the desktop app's commands fail. */
export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const isFile = body instanceof Blob || body instanceof Uint8Array;
  const response = await fetch(`/api${path}`, {
    method,
    headers: {
      "X-Blesus": "1",
      ...(body !== undefined && !isFile ? { "Content-Type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : isFile ? (body as BodyInit) : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    // A session that ended (or was ended by the admin) goes back to sign-in.
    if (response.status === 401 && path.startsWith("/invoke/")) location.reload();
    throw data?.error ?? `server error ${response.status}`;
  }
  return data as T;
}

const filePath = (path: string) =>
  path
    .replace(/^upload:\//, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");

export function uploadFile(path: string, data: Blob | Uint8Array): Promise<unknown> {
  return request("PUT", `/files/${filePath(path)}`, data);
}

export async function readUpload(path: string): Promise<Uint8Array> {
  const response = await fetch(`/api/files/${filePath(path)}`);
  if (!response.ok) throw `can't read ${path}`;
  return new Uint8Array(await response.arrayBuffer());
}

/** Saves to the browser's downloads. "download:name" is where "Save as" points. */
export function download(path: string, data: BlobPart, type = "application/octet-stream"): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([data], { type }));
  link.download = path.replace(/^download:\/?/, "").split("/").pop() || "download";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
