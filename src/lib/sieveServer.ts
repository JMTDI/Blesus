// Finding a mail server's Sieve service, shared by the settings screen and the
// "Filter this sender" menu.

export interface SieveServer {
  port: number;
  security: "ssl" | "starttls";
}

export const sieveSettingKey = (accountId: number) => `sieve_server_${accountId}`;

/** Where to look, most likely first. Forward Email uses 2190 for STARTTLS. */
export function sieveGuesses(host: string): SieveServer[] {
  const standard: SieveServer[] = [
    { port: 4190, security: "starttls" },
    { port: 4190, security: "ssl" },
    { port: 2190, security: "starttls" },
  ];
  return host.endsWith("forwardemail.net") ? [standard[2]!, standard[1]!] : standard;
}

/** A name every server takes, not already used by another script. */
export function plainScriptName(name: string, taken: { name: string }[]): string {
  const base = name.replace(/[^\w.+-]+/g, "-").replace(/^-+|-+$/g, "") || "filters";
  let plain = base;
  for (let n = 2; taken.some((s) => s.name === plain); n++) plain = `${base}-${n}`;
  return plain;
}
