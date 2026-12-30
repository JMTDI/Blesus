// The "Ask AI" card above search results.

import { useEffect, useRef, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { openMail } from "@/lib/openMail";
import { addressName } from "@/lib/time";
import { request } from "./api";
import { askAi, type Source } from "./aiAnswer";

let available: Promise<boolean> | null = null;

/** Whether this server runs a model. */
function useAi(): boolean {
  const [ai, setAi] = useState(false);
  useEffect(() => {
    available ??= request<{ ai?: boolean }>("GET", "/me").then((me) => me.ai === true, () => false);
    void available.then(setAi);
  }, []);
  return ai;
}

/**
 * `question` is what's typed, `search` the same with its spelling fixed. With
 * `auto`, when an ordinary search found nothing, it asks without being tapped.
 */
export function AskAi({ question, search, auto }: { question: string; search: string; auto: boolean }) {
  const ai = useAi();
  const [state, setState] = useState<"idle" | "working" | "done">("idle");
  const [answer, setAnswer] = useState("");
  const [sources, setSources] = useState<Source[]>([]);
  const [error, setError] = useState("");
  const running = useRef<AbortController | null>(null);
  const asked = useRef(false);

  // A new question starts over, and stops the model working on the old one.
  useEffect(() => {
    asked.current = false;
    setState("idle");
    setAnswer("");
    setSources([]);
    setError("");
    return () => running.current?.abort();
  }, [question]);

  useEffect(() => {
    if (!ai || !auto || search.length < 3) return;
    // A moment longer, in case there's more to type: the model is slow to start.
    const timer = window.setTimeout(() => {
      if (!asked.current) void ask();
    }, 1200);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ask only reads `search`
  }, [ai, auto, search, question]);

  async function ask() {
    asked.current = true;
    const controller = new AbortController();
    running.current = controller;
    setState("working");
    setAnswer("");
    setError("");
    try {
      await askAi(search, controller.signal, setSources, setAnswer);
    } catch (problem) {
      if (controller.signal.aborted) return;
      setError(String(problem));
    }
    if (!controller.signal.aborted) setState("done");
  }

  if (!ai) return null;

  return (
    <div className="m-3 rounded-xl border border-soft bg-sunken p-3 text-[13px]">
      {state === "idle" ? (
        <button type="button" onClick={() => void ask()} className="flex w-full items-center gap-2 text-left text-primary">
          <Sparkles size={15} className="shrink-0 text-[color:var(--accent)]" />
          <span className="min-w-0 flex-1 truncate">Ask AI: {question}</span>
        </button>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="flex items-center gap-2 text-[11.5px] text-muted" role="status">
            {state === "working" ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Sparkles size={13} className="text-[color:var(--accent)]" />
            )}
            {state === "done" ? "AI answer. It can be wrong, so check the email." : answer ? "Writing…" : "Reading your mail… this takes a moment."}
          </p>
          {answer && <p className="whitespace-pre-wrap break-words text-primary">{answer}</p>}
          {error && <p className="text-[color:var(--color-danger)]">{error}</p>}
          {sources.length > 0 && (
            <ul className="flex flex-col gap-1 border-t border-soft pt-2">
              {sources.map((source) => (
                <li key={`${source.accountId}:${source.folderPath}:${source.uid}`}>
                  <button
                    type="button"
                    onClick={() => openMail(source, { keepSearch: true, stayInAllInboxes: true })}
                    className="w-full truncate text-left text-[12px] text-secondary hover:text-primary"
                  >
                    {addressName(source.from) || source.from} · {source.subject}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {state === "done" && (
            <button type="button" onClick={() => void ask()} className="self-start text-[12px] text-[color:var(--accent)]">
              Ask again
            </button>
          )}
        </div>
      )}
    </div>
  );
}
