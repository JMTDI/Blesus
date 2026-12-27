// The easy editor for a hand-written blocklist script: its sender lists, word
// lists and brand rules, edited in place. See lib/blocklist.ts.

import { useState, type ReactNode } from "react";
import { Check, ChevronRight, Pencil, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import {
  addBrand,
  addEntry,
  check,
  kindOf,
  literal,
  readableDomain,
  removeBrand,
  removeEntry,
  renameLink,
  replaceEntry,
  setBrandDomains,
  setBrandLookalike,
  setBrandWords,
  setLink,
  type Blocklist,
  type Brand,
  type Entry,
  type Link,
  type ListId,
} from "@/lib/blocklist";

/** Listing one of these covers everyone who uses it. */
const PROVIDERS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com",
]);

const iconButton = "flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-primary";

interface Change {
  onChange: (script: string) => void;
  script: string;
}

export function BlocklistEditor({ script, lists, onChange }: Change & { lists: Blocklist }) {
  const change = { script, onChange };
  const count = (entries?: Entry[] | null) => entries?.length ?? 0;
  const { chains } = lists;

  return (
    <div className="flex flex-col gap-2">
      <p className="text-[12px] text-muted">
        New mail is checked in this order: <b>1.</b> always block, <b>2.</b> trusted senders, <b>3.</b> content rules.
        Blocking wins over trusting. Anything you don't change stays exactly as it was.
      </p>
      {lists.tooLong.length > 0 && (
        <p role="alert" className="text-[12px] text-[color:var(--color-danger)]">
          A sender list is over 4,000 characters. Some mail servers cut off lists that long, so entries near the end
          might stop working.
        </p>
      )}

      {(chains.blockedDomains || chains.blockedAddresses) && (
        <Section title="1. Always block" count={count(chains.blockedDomains) + count(chains.blockedAddresses)} note="Deleted for good, even from trusted senders.">
          {chains.blockedDomains && (
            <EntryList {...change} id="blockedDomains" title="Blocked domains" hint="Includes their subdomains." entries={chains.blockedDomains} placeholder="example.com" />
          )}
          {chains.blockedAddresses && (
            <EntryList {...change} id="blockedAddresses" title="Blocked addresses" entries={chains.blockedAddresses} placeholder="name@example.com" />
          )}
        </Section>
      )}

      {(chains.trustedDomains || chains.trustedAddresses) && (
        <Section
          title="2. Trusted senders"
          count={count(chains.trustedDomains) + count(chains.trustedAddresses)}
          note="Skip the content rules, as long as the mail passes its sender checks (DMARC, SPF)."
        >
          {chains.trustedDomains && (
            <EntryList {...change} id="trustedDomains" title="Trusted domains" hint="Includes their subdomains." entries={chains.trustedDomains} placeholder="example.com" />
          )}
          {chains.trustedAddresses && (
            <EntryList {...change} id="trustedAddresses" title="Trusted addresses" entries={chains.trustedAddresses} placeholder="name@example.com" />
          )}
        </Section>
      )}

      {lists.links && (
        <Section title="3. Links in messages" count={lists.links.length} note="Mail linking to these sites.">
          <LinkList {...change} links={lists.links} available={lists.linkLists} />
        </Section>
      )}

      {(lists.names || lists.subjects || lists.phrases.length > 0) && (
        <Section
          title="3. Names, subjects and phrases"
          count={count(lists.names) + count(lists.subjects) + lists.phrases.reduce((n, p) => n + p.entries.length, 0)}
          note="Matched anywhere in the text, ignoring capitals."
        >
          {lists.names && <EntryList {...change} id="names" title="Sender names to delete" entries={lists.names} placeholder="Words in the sender's name" />}
          {lists.subjects && <EntryList {...change} id="subjects" title="Subjects to delete" entries={lists.subjects} placeholder="Words in the subject" />}
          {lists.phrases.map((list) => (
            <EntryList
              key={list.id}
              {...change}
              id={list.id}
              title={`Phrases to ${list.hold ? "hold for review" : "delete"}${exception(list.except)}`}
              entries={list.entries}
              placeholder="A phrase"
            />
          ))}
        </Section>
      )}

      {lists.brands.length > 0 && (
        <Section
          title="3. Brand impersonation"
          count={lists.brands.length}
          note="Mail using a brand's name from a domain that isn't theirs is deleted."
        >
          <Brands {...change} brands={lists.brands} />
        </Section>
      )}
      <p className="text-[11.5px] text-disabled">
        Other checks (header fingerprints, foreign scripts, image-only mail and the rest) are kept as they are; change
        them under Code.
      </p>
    </div>
  );
}

/** Which senders a phrase list leaves alone, for its title. */
function exception(pattern: string | null): string {
  if (!pattern) return "";
  if (pattern === "\\.gov$") return " (except from .gov)";
  if (pattern.includes("juno")) return " (except from Juno and NetZero)";
  return ` (except from ${readableDomain(pattern)})`;
}

function Section({ title, count, note, children }: { title: string; count: number; note: string; children: ReactNode }) {
  return (
    <details className="group rounded-lg border border-soft bg-raised">
      <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-2.5">
        <ChevronRight size={14} className="shrink-0 text-muted transition-transform group-open:rotate-90" />
        <span className="flex-1 text-[13px] font-semibold text-primary">{title}</span>
        <span className="text-[11.5px] tabular-nums text-muted">{count}</span>
      </summary>
      <div className="flex flex-col gap-4 border-t border-soft px-3 py-3">
        <p className="text-[12px] text-muted">{note}</p>
        {children}
      </div>
    </details>
  );
}

/** Asks before listing a whole mail provider; false to stop. */
function sure(id: ListId, value: string): boolean {
  if (!PROVIDERS.has(value)) return true;
  if (id === "blockedDomains") return window.confirm(`This deletes all mail from everyone at ${value}. Add it anyway?`);
  if (id === "trustedDomains") return window.confirm(`This trusts everyone at ${value}, spammers too. Add it anyway?`);
  return true;
}

const same = (entries: Entry[], value: string, but?: number) =>
  entries.some((e) => e.index !== but && e.text.toLowerCase() === value.toLowerCase());

function EntryList({
  script,
  onChange,
  id,
  title,
  hint,
  entries,
  placeholder,
}: Change & { id: ListId; title: string; hint?: string; entries: Entry[]; placeholder: string }) {
  const [adding, setAdding] = useState("");
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<{ index: number; value: string } | null>(null);
  const [error, setError] = useState("");
  const shown = filter ? entries.filter((e) => e.text.toLowerCase().includes(filter.toLowerCase())) : entries;

  /** Checks what was typed, then applies it. */
  function apply(input: string, but: number | undefined, edit: (value: string) => string): boolean {
    const result = check(kindOf(id), input);
    if ("error" in result) return (setError(result.error), false);
    if (same(entries, result.value, but)) return (setError("That's already in the list."), false);
    if (!sure(id, result.value)) return false;
    setError("");
    onChange(edit(result.value));
    return true;
  }

  const add = () => apply(adding, undefined, (value) => addEntry(script, id, value)) && setAdding("");
  const save = () =>
    editing && apply(editing.value, editing.index, (value) => replaceEntry(script, id, editing.index, value)) && setEditing(null);

  return (
    <div role="group" aria-label={title} className="flex flex-col gap-1.5">
      <div>
        <p className="text-[12.5px] font-semibold text-primary">{title}</p>
        {hint && <p className="text-[11.5px] text-muted">{hint}</p>}
      </div>
      <div className="flex gap-2">
        <Input
          aria-label={`Add to ${title}`}
          value={adding}
          placeholder={placeholder}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => (setAdding(e.target.value), setError(""))}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
          className="min-w-0 flex-1"
        />
        <Button size="sm" onClick={add}>
          Add
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-[12px] text-[color:var(--color-danger)]">
          {error}
        </p>
      )}
      {entries.length > 8 && (
        <Input aria-label={`Search ${title}`} value={filter} placeholder={`Search ${entries.length} entries`} onChange={(e) => setFilter(e.target.value)} />
      )}
      {entries.length === 0 ? (
        <p className="text-[12px] text-disabled">Nothing listed.</p>
      ) : (
        <ul className="max-h-64 overflow-y-auto rounded-md border border-soft">
          {shown.map((entry) => (
            <li key={entry.index} className="flex items-center gap-1 border-b border-soft px-2 py-1 last:border-b-0">
              {editing?.index === entry.index ? (
                <>
                  <Input
                    aria-label={`New value for ${entry.text}`}
                    autoFocus
                    value={editing.value}
                    onChange={(e) => (setEditing({ ...editing, value: e.target.value }), setError(""))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") (e.preventDefault(), save());
                      if (e.key === "Escape") (e.stopPropagation(), setEditing(null));
                    }}
                    className="h-7 min-w-0 flex-1"
                  />
                  <button type="button" className={iconButton} aria-label="Keep change" onClick={save}>
                    <Check size={14} />
                  </button>
                  <button type="button" className={iconButton} aria-label="Cancel change" onClick={() => (setEditing(null), setError(""))}>
                    <X size={14} />
                  </button>
                </>
              ) : (
                <>
                  <span className={`min-w-0 flex-1 break-all text-[12.5px] text-primary ${entry.pattern ? "font-mono" : ""}`}>{entry.text}</span>
                  {!entry.pattern && (
                    <button type="button" className={iconButton} aria-label={`Edit ${entry.text}`} onClick={() => setEditing({ index: entry.index, value: entry.text })}>
                      <Pencil size={13} />
                    </button>
                  )}
                  <button type="button" className={iconButton} aria-label={`Remove ${entry.text}`} onClick={() => (setEditing(null), onChange(removeEntry(script, id, entry.index)))}>
                    <Trash2 size={13} />
                  </button>
                </>
              )}
            </li>
          ))}
          {shown.length === 0 && <li className="px-2 py-1.5 text-[12px] text-disabled">No match.</li>}
        </ul>
      )}
    </div>
  );
}

const messageChoice = (value: string) => (value === "off" ? null : (value as "delete" | "hold"));

type LinkLists = Blocklist["linkLists"];

function MessageSelect({ label, value, available, onChange }: { label: string; value: Link["message"]; available: LinkLists; onChange: (value: Link["message"]) => void }) {
  return (
    <Select aria-label={label} value={value ?? "off"} onChange={(e) => onChange(messageChoice(e.target.value))} className="h-7 text-[12px]">
      {available.delete && <option value="delete">Delete</option>}
      {available.hold && <option value="hold">Hold for review</option>}
      <option value="off">Don't check</option>
    </Select>
  );
}

function LinkList({ script, onChange, links, available }: Change & { links: Link[]; available: LinkLists }) {
  const [adding, setAdding] = useState<{ domain: string; message: Link["message"]; parts: boolean }>({
    domain: "",
    message: available.delete ? "delete" : "hold",
    parts: available.delete && available.parts,
  });
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<{ from: string; value: string } | null>(null);
  const [error, setError] = useState("");
  const shown = filter ? links.filter((l) => l.domain.includes(filter.toLowerCase())) : links;
  const listed = (domain: string) => links.some((l) => l.domain === domain);

  function checked(input: string): string | null {
    const result = check("domain", input);
    if ("error" in result) return (setError(result.error), null);
    if (listed(result.value)) return (setError("That's already in the list."), null);
    setError("");
    return result.value;
  }

  function add() {
    if (!adding.message && !adding.parts) return setError("Choose where to look for it.");
    const domain = checked(adding.domain);
    if (!domain) return;
    onChange(setLink(script, domain, adding.message, adding.parts));
    setAdding({ ...adding, domain: "" });
  }

  function save() {
    if (!editing) return;
    if (editing.value.trim().toLowerCase() === editing.from) return setEditing(null);
    const domain = checked(editing.value);
    if (!domain) return;
    onChange(renameLink(script, editing.from, domain));
    setEditing(null);
  }

  return (
    <div role="group" aria-label="Link domains" className="flex flex-col gap-1.5">
      <p className="text-[11.5px] text-muted">
        “Message text” is the plain text (or the whole message if it has none). “Other parts” is what you can read in
        every part, and it deletes.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Add a link domain"
          value={adding.domain}
          placeholder="example.com"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => (setAdding({ ...adding, domain: e.target.value }), setError(""))}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
          className="min-w-[160px] flex-1"
        />
        <MessageSelect
          label="In the message text"
          available={available}
          value={adding.message}
          onChange={(message) => setAdding({ ...adding, message, parts: available.parts && message === "delete" })}
        />
        {available.parts && (
          <label className="flex items-center gap-1.5 text-[12px] text-primary">
            <input type="checkbox" checked={adding.parts} onChange={(e) => setAdding({ ...adding, parts: e.target.checked })} />
            Delete in other parts
          </label>
        )}
        <Button size="sm" onClick={add}>
          Add
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-[12px] text-[color:var(--color-danger)]">
          {error}
        </p>
      )}
      <Input aria-label="Search link domains" value={filter} placeholder={`Search ${links.length} domains`} onChange={(e) => setFilter(e.target.value)} />
      <ul className="max-h-80 overflow-y-auto rounded-md border border-soft">
        {shown.map((link) => (
          <li key={link.domain} aria-label={link.domain} className="flex flex-wrap items-center gap-2 border-b border-soft px-2 py-1.5 last:border-b-0">
            {editing?.from === link.domain ? (
              <>
                <Input
                  aria-label={`New value for ${link.domain}`}
                  autoFocus
                  value={editing.value}
                  onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.preventDefault(), save());
                    if (e.key === "Escape") (e.stopPropagation(), setEditing(null));
                  }}
                  className="h-7 min-w-0 flex-1"
                />
                <button type="button" className={iconButton} aria-label="Keep change" onClick={save}>
                  <Check size={14} />
                </button>
                <button type="button" className={iconButton} aria-label="Cancel change" onClick={() => (setEditing(null), setError(""))}>
                  <X size={14} />
                </button>
              </>
            ) : (
              <>
                <span className="min-w-[140px] flex-1 break-all text-[12.5px] text-primary">{link.domain}</span>
                <MessageSelect
                  label={`${link.domain} in the message text`}
                  available={available}
                  value={link.message}
                  onChange={(message) => onChange(setLink(script, link.domain, message, link.parts))}
                />
                {available.parts && (
                  <label className="flex items-center gap-1 text-[11.5px] text-muted">
                    <input
                      type="checkbox"
                      aria-label={`${link.domain} delete in other parts`}
                      checked={link.parts}
                      onChange={(e) => onChange(setLink(script, link.domain, link.message, e.target.checked))}
                    />
                    Other parts
                  </label>
                )}
                <button type="button" className={iconButton} aria-label={`Edit ${link.domain}`} onClick={() => setEditing({ from: link.domain, value: link.domain })}>
                  <Pencil size={13} />
                </button>
                <button type="button" className={iconButton} aria-label={`Remove ${link.domain}`} onClick={() => onChange(setLink(script, link.domain, null, false))}>
                  <Trash2 size={13} />
                </button>
              </>
            )}
          </li>
        ))}
        {shown.length === 0 && <li className="px-2 py-1.5 text-[12px] text-disabled">No match.</li>}
      </ul>
    </div>
  );
}

const words = (input: string) =>
  input
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);

/** Each word, checked; or why not. */
function checkedWords(input: string): { words: string[] } | { error: string } {
  const list = words(input);
  if (list.length === 0) return { error: "Type the brand's name." };
  return list.some((w) => !/^[\p{L}\p{N} .&'-]{2,40}$/u.test(w))
    ? { error: "Names can use letters, numbers, spaces and . & ' -" }
    : { words: list };
}

function Brands({ script, onChange, brands }: Change & { brands: Brand[] }) {
  const [adding, setAdding] = useState({ words: "", domains: "", lookalike: true });
  const [error, setError] = useState("");

  function add() {
    const name = checkedWords(adding.words);
    if ("error" in name) return setError(name.error);
    const domains = words(adding.domains).map((d) => check("domain", d));
    const bad = domains.find((d) => "error" in d);
    if (domains.length === 0 || bad) return setError("Enter the brand's real domains, such as brand.com.");
    const title = name.words[0]!.replace(/^./, (c) => c.toUpperCase());
    if (brands.some((b) => b.title.toLowerCase() === title.toLowerCase())) return setError(`${title} is already listed.`);
    setError("");
    onChange(addBrand(script, title, name.words, domains.map((d) => (d as { value: string }).value), adding.lookalike));
    setAdding({ words: "", domains: "", lookalike: true });
  }

  return (
    <div className="flex flex-col gap-2">
      {brands.map((brand, index) => (
        <BrandCard key={`${brand.title}:${index}`} script={script} onChange={onChange} brand={brand} index={index} />
      ))}
      <div role="group" aria-label="Add a brand" className="flex flex-col gap-1.5 rounded-md border border-soft p-2.5">
        <p className="text-[12.5px] font-semibold text-primary">Add a brand</p>
        <Input aria-label="Brand name" value={adding.words} placeholder="Name in the sender, e.g. netflix" onChange={(e) => setAdding({ ...adding, words: e.target.value })} />
        <Input
          aria-label="Real domains"
          value={adding.domains}
          placeholder="Their real domains, e.g. netflix.com"
          autoCapitalize="off"
          onChange={(e) => setAdding({ ...adding, domains: e.target.value })}
        />
        <label className="flex items-center gap-1.5 text-[12px] text-primary">
          <input type="checkbox" checked={adding.lookalike} onChange={(e) => setAdding({ ...adding, lookalike: e.target.checked })} />
          Also delete look-alike sender domains containing the name
        </label>
        {error && (
          <p role="alert" className="text-[12px] text-[color:var(--color-danger)]">
            {error}
          </p>
        )}
        <Button size="sm" className="self-start" onClick={add}>
          Add brand
        </Button>
      </div>
    </div>
  );
}

const MATCHES = {
  anywhere: "anywhere in the sender's name",
  wordStart: "at the start of a word in the sender's name",
  word: "as a whole word in the sender's name",
};

function BrandCard({ script, onChange, brand, index }: Change & { brand: Brand; index: number }) {
  const [names, setNames] = useState<string | null>(null);
  const [domain, setDomain] = useState("");
  const [error, setError] = useState("");

  function saveNames() {
    const result = checkedWords(names ?? "");
    if ("error" in result) return setError(result.error);
    setError("");
    onChange(setBrandWords(script, index, result.words));
    setNames(null);
  }

  function addDomain() {
    const result = check("domain", domain);
    if ("error" in result) return setError(result.error);
    if (brand.domains.some((d) => d.text === result.value)) return setError("That's already listed.");
    setError("");
    onChange(setBrandDomains(script, index, brand.domains.map((d) => d.index), [result.value]));
    setDomain("");
  }

  return (
    <details className="group/brand rounded-md border border-soft">
      <summary className="flex cursor-pointer select-none items-center gap-2 px-2.5 py-1.5">
        <ChevronRight size={13} className="shrink-0 text-muted transition-transform group-open/brand:rotate-90" />
        <span className="flex-1 text-[12.5px] text-primary">{brand.title}</span>
      </summary>
      <div className="flex flex-col gap-2 border-t border-soft px-2.5 py-2">
        {brand.match && (
          <div className="flex flex-col gap-1">
            <p className="text-[11.5px] text-muted">Looked for {MATCHES[brand.match]}:</p>
            {brand.words ? (
              <div className="flex gap-2">
                <Input
                  aria-label={`${brand.title} names`}
                  value={names ?? brand.words.join(", ")}
                  onChange={(e) => (setNames(e.target.value), setError(""))}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), saveNames())}
                  className="min-w-0 flex-1"
                />
                {names !== null && names !== brand.words.join(", ") && (
                  <Button size="sm" onClick={saveNames}>
                    Keep
                  </Button>
                )}
              </div>
            ) : (
              <p className="break-all font-mono text-[12px] text-primary">{brand.wordsPattern}</p>
            )}
          </div>
        )}
        <div className="flex flex-col gap-1">
          <p className="text-[11.5px] text-muted">Their real domains (with subdomains):</p>
          <ul className="flex flex-wrap gap-1">
            {brand.domains.map((d) => (
              <li key={d.index} className="flex items-center gap-1 rounded-md border border-soft py-0.5 pl-2 pr-0.5 text-[12px] text-primary">
                <span className="break-all">{d.pattern ? readableDomain(d.text) : (literal(d.text) ?? d.text)}</span>
                {brand.domains.length > 1 && (
                  <button
                    type="button"
                    className="flex h-5 w-5 items-center justify-center rounded text-muted hover:bg-hover hover:text-primary"
                    aria-label={`Remove ${d.pattern ? readableDomain(d.text) : d.text} from ${brand.title}`}
                    onClick={() => onChange(setBrandDomains(script, index, brand.domains.filter((x) => x !== d).map((x) => x.index)))}
                  >
                    <X size={12} />
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Input
              aria-label={`Add a real domain for ${brand.title}`}
              value={domain}
              placeholder="brand.com"
              autoCapitalize="off"
              onChange={(e) => (setDomain(e.target.value), setError(""))}
              onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addDomain())}
              className="h-8 min-w-0 flex-1"
            />
            <Button size="sm" onClick={addDomain}>
              Add
            </Button>
          </div>
        </div>
        {brand.match && (
          <label className="flex items-center gap-1.5 text-[12px] text-primary">
            <input type="checkbox" checked={brand.lookalike} onChange={(e) => onChange(setBrandLookalike(script, index, e.target.checked))} />
            Also delete look-alike sender domains
          </label>
        )}
        {error && (
          <p role="alert" className="text-[12px] text-[color:var(--color-danger)]">
            {error}
          </p>
        )}
        <button type="button" className="self-start text-[12px] text-[color:var(--color-danger)] hover:underline" onClick={() => onChange(removeBrand(script, index))}>
          Remove this brand
        </button>
      </div>
    </details>
  );
}
