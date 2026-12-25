// Point-and-click filter rules: "when an email looks like this, do that".

import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input, Select } from "@/components/ui/Field";
import {
  endsHere,
  operatorsFor,
  supports,
  takesSeveral,
  type Action,
  type ActionType,
  type Condition,
  type ConditionField,
  type Operator,
  type Rule,
} from "@/lib/sieveBuilder";

const FIELDS: Record<ConditionField, string> = {
  from: "From",
  domain: "Sender's domain",
  to: "To or Cc",
  subject: "Subject",
  body: "Message text",
  size: "Size",
};

const OPERATORS: Record<Operator, string> = {
  contains: "contains",
  notContains: "doesn't contain",
  is: "is exactly",
  isNot: "is not",
  startsWith: "starts with",
  endsWith: "ends with",
  over: "is bigger than",
  under: "is smaller than",
};

const ACTIONS: Record<ActionType, string> = {
  move: "Move to folder",
  read: "Mark as read",
  star: "Star it",
  forward: "Forward a copy to",
  reply: "Send an automatic reply",
  reject: "Send it back",
  delete: "Delete it for good",
};

const EXAMPLES: Record<ConditionField, string> = {
  from: "name@example.com",
  domain: "example.com",
  to: "name@example.com",
  subject: "invoice",
  body: "unsubscribe",
  size: "5",
};

const blankCondition = (): Condition => ({ field: "from", op: "contains", value: "" });

function newAction(type: ActionType): Action {
  switch (type) {
    case "move":
      return { type, folder: "" };
    case "forward":
      return { type, address: "" };
    case "reply":
      return { type, subject: "", message: "", days: 7 };
    case "reject":
      return { type, message: "This address doesn't accept your email." };
    default:
      return { type };
  }
}

/** Ready-made starting points for the common jobs. */
const STARTS: Array<{ label: string; needs: ActionType; rule: () => Rule }> = [
  {
    label: "Sort into a folder",
    needs: "move",
    rule: () => ({ name: "Sort into a folder", match: "all", conditions: [blankCondition()], actions: [newAction("move")], stop: true }),
  },
  {
    label: "Block a sender",
    needs: "delete",
    rule: () => ({ name: "Block senders", match: "all", conditions: [blankCondition()], actions: [newAction("delete")], stop: true }),
  },
  {
    label: "Auto-reply when away",
    needs: "reply",
    rule: () => ({ name: "Away reply", match: "all", conditions: [], actions: [newAction("reply")], stop: false }),
  },
  {
    label: "Blank rule",
    needs: "read",
    rule: () => ({ name: "", match: "all", conditions: [blankCondition()], actions: [newAction("move")], stop: true }),
  },
];

const textarea =
  "w-full resize-y rounded-md border border-soft bg-sunken p-2.5 text-[13px] text-primary outline-none focus:border-strong";
const iconButton = "shrink-0 rounded-md p-1.5 text-muted hover:bg-hover hover:text-primary disabled:opacity-30";

export function SieveBuilder({
  rules,
  folders,
  extensions,
  onChange,
}: {
  rules: Rule[];
  folders: string[];
  extensions: string[];
  onChange: (rules: Rule[]) => void;
}) {
  const update = (index: number, patch: Partial<Rule>) =>
    onChange(rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));

  function move(index: number, by: number) {
    const next = [...rules];
    const [rule] = next.splice(index, 1);
    next.splice(index + by, 0, rule!);
    onChange(next);
  }

  return (
    <div className="flex flex-col gap-3">
      {rules.map((rule, index) => (
        <section
          key={index}
          aria-label={`Rule ${index + 1}`}
          className="flex flex-col gap-3 rounded-lg border border-soft bg-raised p-3"
        >
          <div className="flex items-center gap-1">
            <Input
              aria-label="Rule name"
              value={rule.name}
              placeholder={`Rule ${index + 1}`}
              onChange={(e) => update(index, { name: e.target.value })}
              className="min-w-0 flex-1 font-medium"
            />
            <button type="button" className={iconButton} aria-label="Move rule up" disabled={index === 0} onClick={() => move(index, -1)}>
              <ArrowUp size={15} />
            </button>
            <button type="button" className={iconButton} aria-label="Move rule down" disabled={index === rules.length - 1} onClick={() => move(index, 1)}>
              <ArrowDown size={15} />
            </button>
            <button type="button" className={iconButton} aria-label="Remove rule" onClick={() => onChange(rules.filter((_, i) => i !== index))}>
              <Trash2 size={15} />
            </button>
          </div>

          <Conditions rule={rule} extensions={extensions} onChange={(patch) => update(index, patch)} />
          <Actions rule={rule} folders={folders} extensions={extensions} onChange={(actions) => update(index, { actions })} />

          {rule.actions.some((a) => a.type === "reply") && rules.slice(0, index).some((r) => r.stop || endsHere(r)) && (
            <p className="text-[11.5px] text-muted">
              Emails caught by a rule above that stops won't get this reply. Move this rule to the top to reply to them too.
            </p>
          )}
          {rule.conditions.some((c) => takesSeveral(c.field)) && (
            <p className="text-[11.5px] text-muted">Separate several addresses with commas.</p>
          )}

          {!endsHere(rule) && (
            <label className="flex items-center gap-2 text-[12.5px] text-primary">
              <input type="checkbox" checked={rule.stop} onChange={(e) => update(index, { stop: e.target.checked })} />
              Stop here (don't check the rules below for this email)
            </label>
          )}
        </section>
      ))}

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12.5px] text-muted">{rules.length === 0 ? "What would you like to do?" : "Add:"}</span>
        {STARTS.filter((start) => supports(extensions, start.needs)).map((start) => (
          <Button key={start.label} size="sm" leading={<Plus size={13} />} onClick={() => onChange([...rules, start.rule()])}>
            {start.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

function Conditions({
  rule,
  extensions,
  onChange,
}: {
  rule: Rule;
  extensions: string[];
  onChange: (patch: Partial<Rule>) => void;
}) {
  const set = (conditions: Condition[]) => onChange({ conditions });
  const change = (index: number, patch: Partial<Condition>) =>
    set(rule.conditions.map((c, i) => (i === index ? { ...c, ...patch } : c)));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-primary">
        <span className="font-semibold">When</span>
        {rule.conditions.length > 1 ? (
          <>
            <Select aria-label="How many must be true" value={rule.match} onChange={(e) => onChange({ match: e.target.value as Rule["match"] })}>
              <option value="all">all</option>
              <option value="any">any</option>
            </Select>
            <span>of these are true</span>
          </>
        ) : (
          rule.conditions.length === 0 && <span>any email arrives</span>
        )}
      </div>

      {rule.conditions.map((condition, index) => (
        <div key={index} className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="Look at"
            value={condition.field}
            onChange={(e) => {
              const field = e.target.value as ConditionField;
              const op = operatorsFor(field).includes(condition.op) ? condition.op : operatorsFor(field)[0]!;
              // A size makes no sense as an address, or the other way about.
              const value = (field === "size") === (condition.field === "size") ? condition.value : "";
              change(index, { field, op, value });
            }}
          >
            {(Object.keys(FIELDS) as ConditionField[])
              .filter((field) => field === condition.field || supports(extensions, field))
              .map((field) => (
                <option key={field} value={field}>
                  {FIELDS[field]}
                </option>
              ))}
          </Select>
          <Select aria-label="How to compare" value={condition.op} onChange={(e) => change(index, { op: e.target.value as Operator })}>
            {operatorsFor(condition.field).map((op) => (
              <option key={op} value={op}>
                {OPERATORS[op]}
              </option>
            ))}
          </Select>
          <div className="flex min-w-[180px] flex-1 items-center gap-2">
            <Input
              aria-label="Value"
              value={condition.value}
              inputMode={condition.field === "size" ? "decimal" : undefined}
              autoCapitalize="off"
              autoCorrect="off"
              placeholder={EXAMPLES[condition.field] + (takesSeveral(condition.field) ? ", …" : "")}
              onChange={(e) => change(index, { value: e.target.value })}
              className="min-w-0 flex-1"
            />
            {condition.field === "size" && <span className="text-[12.5px] text-muted">MB</span>}
            <button type="button" className={iconButton} aria-label="Remove condition" onClick={() => set(rule.conditions.filter((_, i) => i !== index))}>
              <X size={14} />
            </button>
          </div>
        </div>
      ))}

      <button type="button" className="self-start text-[12px] font-medium text-accent hover:underline" onClick={() => set([...rule.conditions, blankCondition()])}>
        + Add condition
      </button>
    </div>
  );
}

function Actions({
  rule,
  folders,
  extensions,
  onChange,
}: {
  rule: Rule;
  folders: string[];
  extensions: string[];
  onChange: (actions: Action[]) => void;
}) {
  const change = (index: number, action: Action) => onChange(rule.actions.map((a, i) => (i === index ? action : a)));
  const unused = (Object.keys(ACTIONS) as ActionType[]).filter(
    (type) => supports(extensions, type) && !rule.actions.some((a) => a.type === type),
  );

  return (
    <div className="flex flex-col gap-2">
      <span className="text-[12.5px] font-semibold text-primary">Then</span>

      {rule.actions.map((action, index) => (
        <div key={index} className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Select aria-label="Do this" value={action.type} onChange={(e) => change(index, newAction(e.target.value as ActionType))}>
              {[action.type, ...unused].map((type) => (
                <option key={type} value={type}>
                  {ACTIONS[type]}
                </option>
              ))}
            </Select>
            {action.type === "move" && (
              <Select aria-label="Folder" value={action.folder} onChange={(e) => change(index, { ...action, folder: e.target.value })}>
                <option value="">Choose a folder…</option>
                {(action.folder && !folders.includes(action.folder) ? [action.folder, ...folders] : folders).map((folder) => (
                  <option key={folder} value={folder}>
                    {folder}
                  </option>
                ))}
              </Select>
            )}
            {action.type === "forward" && (
              <Input
                aria-label="Forward to"
                type="email"
                value={action.address}
                placeholder="name@example.com"
                onChange={(e) => change(index, { ...action, address: e.target.value })}
                className="min-w-[180px] flex-1"
              />
            )}
            <button type="button" className={`${iconButton} ml-auto`} aria-label="Remove action" onClick={() => onChange(rule.actions.filter((_, i) => i !== index))}>
              <X size={14} />
            </button>
          </div>

          {action.type === "delete" && <p className="text-[11.5px] text-muted">These emails can't be recovered. They won't go to Trash.</p>}
          {action.type === "reject" && (
            <textarea
              aria-label="Message to send back"
              rows={2}
              value={action.message}
              onChange={(e) => change(index, { ...action, message: e.target.value })}
              className={textarea}
            />
          )}
          {action.type === "reply" && (
            <>
              <Input
                aria-label="Reply subject"
                value={action.subject}
                placeholder="Subject (optional)"
                onChange={(e) => change(index, { ...action, subject: e.target.value })}
              />
              <textarea
                aria-label="Reply message"
                rows={4}
                value={action.message}
                placeholder="I'm away until Monday and will reply when I'm back."
                onChange={(e) => change(index, { ...action, message: e.target.value })}
                className={textarea}
              />
              <label className="flex flex-wrap items-center gap-2 text-[12.5px] text-primary">
                Reply to the same person at most once every
                <Input
                  aria-label="Days between replies"
                  type="number"
                  min={1}
                  value={action.days}
                  onChange={(e) => change(index, { ...action, days: Number(e.target.value) })}
                  className="w-20"
                />
                days
              </label>
            </>
          )}
        </div>
      ))}

      {unused.length > 0 && (
        <button type="button" className="self-start text-[12px] font-medium text-accent hover:underline" onClick={() => onChange([...rule.actions, newAction(unused[0]!)])}>
          + Add action
        </button>
      )}
    </div>
  );
}
