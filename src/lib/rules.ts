// Rules engine. Each rule is { conditions[], actions[] }; conditions AND
// together. Apply pass walks new messages once per sync — ordering matters
// only because move_to actions short-circuit further actions on the same
// message (the message is no longer in the source folder).

import type { MessageSummary } from "@/lib/ipc";

export type RuleField = "from" | "to" | "subject" | "hasAttachment" | "isBulk";
export type RuleOp = "contains" | "equals" | "regex" | "is";

export interface RuleCondition {
  field: RuleField;
  op: RuleOp;
  /** String for contains/equals/regex; boolean for `is`. */
  value: string | boolean;
}

export type RuleAction =
  | { type: "move_to"; folderPath: string }
  | { type: "mark_read" }
  | { type: "star" }
  | { type: "trash" };

export interface RuleSpec {
  id: number;
  accountId: number | null;
  name: string;
  enabled: boolean;
  sortOrder: number;
  conditions: RuleCondition[];
  actions: RuleAction[];
}

function fieldValue(s: MessageSummary, field: RuleField): string | boolean {
  switch (field) {
    case "from":
      return (s.from ?? "").toLowerCase();
    case "to":
      return s.to.join(", ").toLowerCase();
    case "subject":
      return (s.subject ?? "").toLowerCase();
    case "hasAttachment":
      return s.hasAttachments;
    case "isBulk":
      return s.isBulk;
  }
}

/** A field that is yes or no, not text. */
export const isFlagField = (field: RuleField) => field === "hasAttachment" || field === "isBulk";

/** A condition as it's saved, or null if it has nothing to look for. */
export function completeCondition(cond: RuleCondition): RuleCondition | null {
  if (isFlagField(cond.field)) {
    return { field: cond.field, op: "is", value: String(cond.value).trim().toLowerCase() !== "false" };
  }
  return String(cond.value).trim() ? cond : null;
}

export function conditionMatches(s: MessageSummary, cond: RuleCondition): boolean {
  const v = fieldValue(s, cond.field);
  // Rules saved earlier hold "true" as text, with whichever comparison.
  if (typeof v === "boolean") return String(v) === String(cond.value).trim().toLowerCase();
  // Nothing to look for would match everything.
  if (typeof cond.value !== "string" || !cond.value.trim()) return false;
  switch (cond.op) {
    case "contains":
      return v.includes(cond.value.toLowerCase());
    case "equals":
    case "is":
      return v === cond.value.toLowerCase();
    case "regex":
      try {
        return new RegExp(cond.value, "i").test(v);
      } catch {
        return false;
      }
  }
}

export function ruleMatches(s: MessageSummary, rule: RuleSpec): boolean {
  if (!rule.enabled) return false;
  if (rule.conditions.length === 0) return false; // never auto-fire on empty
  return rule.conditions.every((c) => conditionMatches(s, c));
}
