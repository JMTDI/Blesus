import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/Field";
import { deleteSnippet, listSnippets, saveSnippet, type Snippet } from "@/lib/db";
import { toast } from "@/stores/toasts";

type Draft = { id?: number; name: string; body: string };

export function SnippetsSettings() {
  const [snippets, setSnippets] = useState<Snippet[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);

  const reload = () => listSnippets().then(setSnippets);
  useEffect(() => {
    void reload();
  }, []);

  async function save() {
    if (!draft) return;
    try {
      await saveSnippet({ ...draft, name: draft.name.trim() });
      setDraft(null);
      await reload();
    } catch (err) {
      toast.error(`Couldn't save snippet: ${err}`);
    }
  }

  async function remove(id: number) {
    try {
      await deleteSnippet(id);
      await reload();
    } catch (err) {
      toast.error(`Couldn't delete snippet: ${err}`);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {snippets.length === 0 && !draft && (
        <p className="text-[12.5px] text-muted">No snippets yet.</p>
      )}
      <ul className="flex flex-col gap-2">
        {snippets.map((s) => (
          <li key={s.id} className="flex items-center gap-3 rounded-lg border border-soft px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] text-primary">{s.name}</p>
              <p className="truncate text-[12px] text-muted">{s.body}</p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setDraft(s)}>
              Edit
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void remove(s.id)}>
              Delete
            </Button>
          </li>
        ))}
      </ul>

      {draft ? (
        <form
          data-editing
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Field label="Name">
            <Input
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder="e.g. Thanks, will reply soon"
              autoFocus
            />
          </Field>
          <Field label="Text">
            <textarea
              value={draft.body}
              onChange={(e) => setDraft({ ...draft, body: e.target.value })}
              rows={6}
              className="w-full rounded-md border border-soft bg-transparent px-3 py-2 text-[13px] text-primary outline-none focus:border-[color:var(--accent)]"
            />
          </Field>
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={!draft.name.trim() || !draft.body.trim()}
            >
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <Button
          size="sm"
          variant="primary"
          className="self-start"
          leading={<Plus size={14} />}
          onClick={() => setDraft({ name: "", body: "" })}
        >
          New snippet
        </Button>
      )}
    </div>
  );
}
