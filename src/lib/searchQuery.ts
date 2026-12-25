// Splits "from:anna has:attachment budget" into filters and the words to search
// for. Anything that isn't a valid filter stays part of the words.

export interface SearchQuery {
  text: string;
  from: string[];
  to: string[];
  subject: string[];
  hasAttachment: boolean;
  unread: boolean;
  starred: boolean;
  /** Unix seconds; received on or after. */
  after?: number;
  /** Unix seconds; received strictly before. */
  before?: number;
}

/** The start of a year, month or day in local time, or null if it isn't one. */
function startOf(value: string): number | null {
  const match = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?$/.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2] ?? 1), Number(match[3] ?? 1)];
  const date = new Date(year, month - 1, day);
  if (date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.getTime() / 1000;
}

export function parseSearchQuery(input: string): SearchQuery {
  const query: SearchQuery = {
    text: "",
    from: [],
    to: [],
    subject: [],
    hasAttachment: false,
    unread: false,
    starred: false,
  };
  const words: string[] = [];
  let filtered = false;

  // A token is a word or "quoted words", optionally after a "name:".
  for (const [token, name, quoted, bare] of input.matchAll(/(?:(\w+):(?:"([^"]*)"?|(\S*))|\S+)/g)) {
    const key = name?.toLowerCase();
    const value = (quoted ?? bare ?? "").trim();
    const lower = value.toLowerCase();
    let used = true;
    if (key === "from" || key === "to" || key === "subject") {
      if (value) query[key].push(value);
    } else if (key === "has" && /^attachments?$/.test(lower)) {
      query.hasAttachment = true;
    } else if (key === "is" && lower === "unread") {
      query.unread = true;
    } else if (key === "is" && lower === "starred") {
      query.starred = true;
    } else if ((key === "before" || key === "after") && startOf(value) !== null) {
      query[key] = startOf(value)!;
    } else {
      used = false;
      words.push(token);
    }
    filtered ||= used;
  }

  // Without filters the input is searched exactly as typed; quotes around it all are dropped.
  query.text = (filtered ? words.join(" ") : input.trim()).replace(/^"(.*)"$/, "$1");
  return query;
}

export function hasFilters(q: SearchQuery): boolean {
  return (
    q.from.length + q.to.length + q.subject.length > 0 ||
    q.hasAttachment ||
    q.unread ||
    q.starred ||
    q.after !== undefined ||
    q.before !== undefined
  );
}

/** Leaves the mail of switched-off accounts out of a query over `search_index si`. */
export const ACCOUNT_ON = "si.account_id NOT IN (SELECT id FROM accounts WHERE is_enabled = 0)";

/**
 * The filters as SQL over `search_index si` and `messages m`. `bind` adds a
 * parameter and returns its placeholder.
 */
export function filterConditions(q: SearchQuery, bind: (value: unknown) => string): string[] {
  const like = (column: string, value: string) =>
    `${column} LIKE ${bind(`%${value.replace(/[\\%_]/g, "\\$&")}%`)} ESCAPE '\\'`;
  const column = (name: string) => `COALESCE(si.${name}, m.${name})`;
  const received = column("received_at");

  const conditions = [
    ...q.from.map((v) => like(column("from_address"), v)),
    ...q.to.map((v) => like(column("to_addresses"), v)),
    ...q.subject.map((v) => like(column("subject"), v)),
  ];
  // Attachments are only known once a message has been downloaded.
  if (q.hasAttachment) conditions.push("(m.has_attachments = 1 OR si.attachment_text <> '')");
  if (q.unread) conditions.push("m.is_unread = 1");
  if (q.starred) conditions.push("m.is_starred = 1");
  if (q.after !== undefined) conditions.push(`${received} >= ${bind(q.after)}`);
  if (q.before !== undefined) conditions.push(`${received} < ${bind(q.before)}`);

  // The full-text index needs three characters; match shorter words directly.
  if (q.text && q.text.length < 3) {
    const columns = ["subject", "from_address", "to_addresses", "snippet", "text_body"];
    conditions.push(`(${columns.map((c) => like(`si.${c}`, q.text)).join(" OR ")})`);
  }
  return conditions;
}
