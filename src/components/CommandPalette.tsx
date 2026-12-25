import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { cn } from "@/lib/cn";
import { filterCommands, type Command } from "@/lib/commandFilter";
import { formatChord, keysFor, type ShortcutId } from "@/lib/shortcuts";
import { useAccountsStore } from "@/stores/accounts";
import { bodyForThread } from "@/stores/bodies";
import { useComposerStore } from "@/stores/composer";
import { useThreadsStore } from "@/stores/threads";
import { useUiStore } from "@/stores/ui";
import type { Theme } from "@/types";

export function CommandPalette() {
  const open = useUiStore((s) => s.paletteOpen);
  return open ? <Palette /> : null;
}

/** Snapshot of what can be done right now, taken when the palette opens. */
function buildCommands(): Command[] {
  const ui = useUiStore.getState();
  const { accounts, folders, activeAccountId, activeFolderId } = useAccountsStore.getState();
  const threads = useThreadsStore.getState();
  const composer = useComposerStore.getState();

  const account = accounts.find((a) => a.id === activeAccountId);
  const activeFolder = folders.find((f) => f.id === activeFolderId);
  const isLocked = (id: number) =>
    ui.protectedFolderIds.has(id) && !ui.unlockedFolderIds.has(id);
  const signature = account?.signatureHtml ?? null;
  const shortcut = (id: ShortcutId) => {
    const [key] = keysFor(id, ui.shortcuts);
    return key === undefined ? undefined : formatChord(key);
  };

  const commands: Command[] = [
    {
      id: "compose",
      title: "Compose new message",
      shortcut: shortcut("compose"),
      run: () => composer.openCompose(signature),
    },
  ];

  const selected =
    activeFolderId != null && isLocked(activeFolderId)
      ? undefined
      : threads.threads.find((t) => t.id === ui.selectedThreadId);
  if (selected) {
    const body = bodyForThread(selected);
    const html = body?.html ?? null;
    const text = body?.text ?? null;
    const leave = (action: (id: number) => unknown) => () => {
      ui.selectThread(null);
      void action(selected.id);
    };
    const about = selected.subject;
    commands.push(
      {
        id: "reply",
        title: "Reply",
        hint: about,
        shortcut: shortcut("reply"),
        run: () =>
          composer.openReply(selected, html, text, signature, null, account?.email ?? null),
      },
      {
        id: "forward",
        title: "Forward",
        hint: about,
        shortcut: shortcut("forward"),
        run: () => composer.openForward(selected, html, text, signature),
      },
      { id: "archive", title: "Archive", hint: about, shortcut: shortcut("archive"), run: leave(threads.archiveThread) },
      {
        id: "star",
        title: selected.isPinned ? "Unstar" : "Star",
        hint: about,
        shortcut: shortcut("star"),
        run: () => void threads.toggleStar(selected.id),
      },
      {
        id: "move",
        title: "Move to folder…",
        hint: about,
        shortcut: shortcut("move"),
        run: () => ui.openMove(selected.id),
      },
    );
    if (account) {
      commands.push({
        id: "reply-all",
        title: "Reply all",
        hint: about,
        shortcut: shortcut("replyAll"),
        run: () =>
          composer.openReplyAll(selected, html, text, account.email, account.signatureHtml),
      });
    }
    // Deleting from Trash is permanent, so it stays a deliberate key press.
    if (activeFolder?.specialUse !== "trash") {
      commands.push({
        id: "trash",
        title: "Move to Trash",
        hint: about,
        shortcut: shortcut("trash"),
        run: leave(threads.trashThread),
      });
    }
  }

  const goTo = (show: () => void) => () => {
    ui.setListQuery("");
    ui.closeSettings();
    show();
  };
  commands.push({
    id: "starred",
    title: "Go to Starred",
    run: goTo(() => ui.setStarredView(true)),
  });
  for (const folder of folders) {
    if (folder.id <= 0 || isLocked(folder.id)) continue;
    const owner = accounts.find((a) => a.id === folder.accountId);
    commands.push({
      id: `folder-${folder.id}`,
      title: `Go to ${folder.name}`,
      hint: owner?.email,
      run: goTo(() => {
        ui.setStarredView(false);
        ui.setAllInboxes(false);
        useAccountsStore.getState().setActiveAccount(folder.accountId);
        useAccountsStore.getState().setActiveFolder(folder.id);
      }),
    });
  }

  if (activeAccountId != null && activeFolder && !isLocked(activeFolder.id)) {
    commands.push({
      id: "refresh",
      title: "Refresh this folder",
      run: () => void threads.fetchFolder(activeAccountId, activeFolder.path, activeFolder.id),
    });
  }

  const themes: Theme[] = ["light", "dark", "black", "system"];
  for (const theme of themes) {
    commands.push({
      id: `theme-${theme}`,
      title: `Theme: ${theme[0]!.toUpperCase()}${theme.slice(1)}`,
      run: () => ui.setTheme(theme),
    });
  }
  commands.push(
    {
      id: "density",
      title: ui.density === "compact" ? "Use comfortable rows" : "Use compact rows",
      run: () => ui.setDensity(ui.density === "compact" ? "comfortable" : "compact"),
    },
    {
      id: "reading-pane",
      title: ui.readingPane === "right" ? "Hide reading pane" : "Show reading pane",
      run: () => ui.setReadingPane(ui.readingPane === "right" ? "off" : "right"),
    },
    { id: "sidebar", title: "Toggle sidebar", run: ui.toggleSidebar },
    { id: "settings", title: "Open settings", run: ui.openSettings },
    {
      id: "appearance",
      title: "Appearance settings",
      hint: "accent colour theme",
      run: () => ui.openSettingsAt("appearance"),
    },
    { id: "shortcuts", title: "Keyboard shortcuts", run: () => ui.openSettingsAt("keyboard") },
  );

  return commands;
}

function Palette() {
  const setOpen = useUiStore((s) => s.setPaletteOpen);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [commands] = useState(buildCommands);
  const activeRef = useRef<HTMLButtonElement>(null);

  const results = useMemo(() => {
    const matches = filterCommands(commands, query);
    const term = query.trim();
    if (!term) return matches;
    const search: Command = {
      id: "search",
      title: `Search mail for “${term}”`,
      shortcut: formatChord(keysFor("search", useUiStore.getState().shortcuts)[0] ?? ""),
      run: () => {
        const ui = useUiStore.getState();
        ui.closeSettings();
        ui.setStarredView(false);
        ui.setListQuery(term);
        // The box only exists once settings has closed and the list is back.
        requestAnimationFrame(() =>
          document.getElementById("blesus-titlebar-search")?.focus(),
        );
      },
    };
    return [...matches, search];
  }, [commands, query]);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [index, results]);

  function choose(command: Command | undefined) {
    if (!command) return;
    setOpen(false);
    command.run();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      // Keep Escape from also closing settings or the open message.
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setIndex((i) => (results.length === 0 ? 0 : (i + step + results.length) % results.length));
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      choose(results[index]);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex justify-center items-start pt-[14vh]"
      style={{ background: "rgba(0,0,0,0.4)" }}
      onMouseDown={() => setOpen(false)}
    >
      <div
        role="dialog"
        aria-label="Command palette"
        className="w-[560px] max-w-[92vw] rounded-xl bg-raised border border-strong shadow-lift overflow-hidden fade-in"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-2.5 px-4 h-12 border-b border-soft">
          <Search size={15} className="text-muted shrink-0" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            placeholder="Type a command or search…"
            spellCheck={false}
            autoComplete="off"
            className="flex-1 min-w-0 bg-transparent border-0 outline-none text-[14px] text-primary placeholder:text-muted"
          />
        </div>
        <div className="max-h-[46vh] overflow-y-auto p-1.5">
          {results.length === 0 && (
            <div className="px-3 py-6 text-center text-[12.5px] text-muted">No matching command</div>
          )}
          {results.map((command, i) => (
            <button
              key={command.id}
              ref={i === index ? activeRef : undefined}
              type="button"
              tabIndex={-1}
              // Keeps focus in the input, so the arrow keys keep working.
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setIndex(i)}
              onClick={() => choose(command)}
              className={cn(
                "flex items-center w-full h-9 rounded-md text-left text-[13px]",
                i === index && "bg-accent-soft",
              )}
            >
              {/* Padding sits here: globals.css zeroes it on buttons. */}
              <span className="flex items-center gap-3 w-full min-w-0 px-3">
                <span className="text-primary truncate shrink-0 max-w-[60%]">{command.title}</span>
                <span className="text-muted text-[12px] truncate flex-1 min-w-0">{command.hint}</span>
                {command.shortcut && (
                  <kbd className="text-[11px] text-muted border border-strong rounded px-1.5 shrink-0">
                    {command.shortcut}
                  </kbd>
                )}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
