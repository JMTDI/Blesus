<div align="center">

<img src="docs/images/banner.png" alt="Blesus: your mail, on your own terms" width="100%">

[![Release](https://img.shields.io/github/v/release/JMTDI/Blesus?color=6b8cff)](https://github.com/JMTDI/Blesus/releases)
[![Downloads](https://img.shields.io/github/downloads/JMTDI/Blesus/total?color=b267ff)](https://github.com/JMTDI/Blesus/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-2fd8ff.svg)](LICENSE)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-24C8DB.svg?logo=tauri&logoColor=white)](https://tauri.app)
[![Rust](https://img.shields.io/badge/Rust-mail%20engine-ff7a3d.svg?logo=rust&logoColor=white)](core/)
[![Self-hostable](https://img.shields.io/badge/self--host-Docker-2496ED.svg?logo=docker&logoColor=white)](server/README.md)

**[📦 Download](#-download)** &nbsp;·&nbsp;
**[🚀 Host your own](#-host-your-own)** &nbsp;·&nbsp;
**[✨ Features](#-features)** &nbsp;·&nbsp;
**[🎹 Shortcuts](#-keyboard-shortcuts)** &nbsp;·&nbsp;
**[🔧 Build](#-build-from-source)**

</div>

# Blesus

A fast, private email client. Run it as a **desktop app** on Windows, macOS or
Linux, or **self-host it** as a web app for a few people and use it from any
browser, including phones. Both are built from this one repository and share
their screens and mail engine. Multi-account IMAP, rich composer, FTS5 full-text
search, rules engine, keyboard-first. **No cloud service, no telemetry, no
tracking.**

<img src="docs/images/screenshots.png" alt="Blesus on a wide screen and on a phone" width="100%">

<table>
<tr>
<td width="33%" valign="top"><h3>⚡ Quick</h3>Delete and archive take effect at once. Recent mail is downloaded ahead, so it opens instantly and reads offline.</td>
<td width="33%" valign="top"><h3>🔒 Private</h3>Your mail stays between you, your mail provider and, if you like, your own server. Remote images can be blocked.</td>
<td width="33%" valign="top"><h3>🔎 Finds things</h3>Full-text search that matches parts of words, forgives misspellings and reads inside PDFs and documents.</td>
</tr>
<tr>
<td width="33%" valign="top"><h3>⌨️ Keyboard-first</h3>A command palette and shortcuts for everything you do often, all of which you can change.</td>
<td width="33%" valign="top"><h3>🧹 Tidy inbox</h3>Rules, server filters with a no-code editor, snooze, category tabs and one-click unsubscribe.</td>
<td width="33%" valign="top"><h3>📱 On your phone</h3>Self-hosted, it works in any browser, with push notifications and press-and-hold menus.</td>
</tr>
</table>

> **Status:** usable day to day; pre-1.0.

---

## 🧭 Two ways to run it

| | Desktop app | Self-hosted server |
|---|---|---|
| Where it runs | Your computer | Your own server, in Docker |
| Who uses it | You | You and people you invite, each kept apart |
| Passwords are kept in | The system keychain | An encrypted file per user on the server |
| New mail is fetched | While the app runs, also from the tray | Always, even with no browser open |
| Scheduled send | While the app runs | Sent by the server on time |
| Notifications | System notifications | Push notifications, including iPhone and iPad |
| Sign-in | None; folder passwords | Accounts with two-step sign-in, app lock |
| AI | None | Optional **Ask AI**, with a small model on your server |

Get the desktop app under [Download](#-download). To set up a server, follow
[Host your own](#-host-your-own) or the full guide in
**[server/README.md](server/README.md)**.

---

## 🚀 Host your own

On a Linux server with Docker, a domain pointing at it and ports 80 and 443
open:

```sh
git clone https://github.com/JMTDI/Blesus.git && cd Blesus
echo "BLESUS_DOMAIN=your-domain.example" > .env
docker compose up -d --build
docker compose logs blesus   # prints the link that creates the first admin
```

HTTPS is set up for you. Hardening, updates and backups are covered in
**[server/README.md](server/README.md)**.

---

## ✨ Features

These work in both the desktop app and the web app unless marked. Open a
section to see it.

<details>
<summary><b>📬 Email &amp; IMAP</b></summary>

- **Multi-account IMAP** over SSL/TLS or STARTTLS (unencrypted connections are refused); connections are reused, so actions are quick
- **All inboxes** — with more than one account, a combined list labelled by account (Settings → General → Combined inbox)
- **IMAP IDLE** for real-time push updates without polling
- **Changes made elsewhere** — new, read, starred, moved and deleted mail and new folders from other mail apps are picked up
- **Download mail ahead** — recent messages are fetched in the background, so they open at once, can be read offline and show a preview line (can be turned off)
- **Instant delete and archive** — the list updates at once and the server is told behind it
- **Offline queue** — archive, delete, star and mark read without a connection; changes are sent in order once the server is reachable
- **Undo** — take back an archive, move to Trash or move to folder for a few seconds (the Undo button, or `z`)
- **Verification codes** — a Copy button on sign-in emails and on their notifications
- **Threading** — automatic conversation grouping by Message-ID / In-Reply-To / References (RFC 5322); subject normalization strips Re:/Fwd:/Aw:/Sv: prefixes across 8+ languages
- **Thread merge & split** — manually combine mis-threaded conversations or break messages out as standalone
- **UID-based flag sync** — star, read, archive, trash propagated to the server via `UID STORE` / `UID MOVE`
- **Snooze** — surfaces a thread at a chosen time using a custom IMAP keyword; survives reinstalls because it lives on the server
- Batch fetching (200 headers / 200 bodies per request) with server login-limit awareness (Fastmail, etc.)

</details>

<details>
<summary><b>📤 Sending</b></summary>

- **Two sending paths per account**: SMTP (lettre) or **Resend API**
- **Resend template picker** in the composer — browse and send pre-built templates
- Full RFC 2822 compliance (Message-ID, In-Reply-To, References, multipart MIME)
- Multiple recipients — To / Cc / Bcc
- **Outbox** — an email waits there until it is really sent; one that fails stays, marked, and can be edited and sent again
- **Scheduled send** — queue a message for delivery at any future time
- **Undo send** — configurable 0 / 5 / 10 / 30 second cancellation window
- **Confirm before send** guard (optional modal)
- Auto-appends to Sent folder after successful delivery
- **Send-only accounts** — appear in the From selector without an inbox
- **IMAP-only accounts** — receive mail but never appear as a sender
- **Turn accounts off and on** — a switched-off account keeps its settings and mail but stops syncing and is hidden until you turn it on again

</details>

<details>
<summary><b>✍️ Composer</b></summary>

- **Rich text editor** (TipTap): bold, italic, underline, strikethrough, text/background color, font family, font size, headings, bullet & numbered lists, blockquotes, code blocks, horizontal rule, links, inline images
- **Pictures in the message** — paste or drop a picture to put it in the text; take one with the camera
- **Emoji picker**
- **Text snippets** — save replies you type often and insert them from the toolbar
- **Attachments** — multiple files, paste or drag and drop, remove before send; forwarding keeps the original's attachments
- **Auto-save drafts** every few seconds; a reply you closed opens again where you left it
- **Reply / Reply All / Forward** with HTML-escaped quoting
- **Replies go from the address the email came in on**, including an alias on your own domain that has no account here (your mail server has to allow sending as it)
- Per-account **HTML signature** (auto-inserted, preserved on account switch)
- Multiple From accounts with color indicator

</details>

<details>
<summary><b>🔎 Full-text search</b></summary>

- SQLite **FTS5 with trigram tokenizer** — substring matches work ("tea" finds "ocean")
- Indexes subject, from, to, snippet, and full body text
- **Misspellings** — a search that finds nothing is retried with words from your own mail
- **Full-mailbox indexer** — two-phase (headers first, then bodies), cancellable at any time, shows live progress
- **Attachment text extraction** for search: PDF text layer + OCR fallback, DOCX (Mammoth), XLSX/XLS, plain text
- **Search** (`/`) with 150 ms debounce and result count
- **Filters** — `from:`, `to:`, `subject:` (quote several words), `has:attachment` (downloaded mail only), `is:unread`, `is:starred`, `before:` and `after:` (`2024`, `2024-03` or `2024-03-15`), e.g. `from:anna has:attachment after:2024 invoice`
- **Command palette** (`Ctrl+K` / `Cmd+K`) — jump to folders, run actions, or search

</details>

<details>
<summary><b>🖼️ Attachments &amp; media viewers</b></summary>

- **Images** — inline preview, crop tool with aspect ratio presets, copy to clipboard, save to disk
- **PDF viewer** — page navigation, zoom, in-PDF text search, automatic OCR for image-only pages with word-bounding-box highlighting
- **Audio / Video player** — seek bar, volume control, thread indicator while playing
- **Office documents** — DOCX and XLSX rendered inline
- **OCR engine**: the Windows app uses native `Windows.Media.Ocr` (no install required); elsewhere Tesseract.js; results cached in the database

</details>

<details>
<summary><b>🧹 Rules and filters</b></summary>

- **Conditions**: from, to, subject, hasAttachment, isBulk — operators: contains, equals, regex, is
- **Actions**: move to folder, mark as read, star, trash
- Multiple conditions ANDed; configurable execution order; enable/disable per rule; per-account or global scope
- Auto-applies on every sync, while the app or a tab is open
- **Server filters (Sieve)** under Settings → Rules — filters your mail server runs even when Blesus is closed. An **easy editor** builds them without code (sort, block, forward, auto-reply), hand-written block lists can be edited as lists, and anything else as code (ManageSieve)
- **Filter this sender** — right-click or press and hold an email to send that sender's (or domain's) mail to Junk or a folder, delete it or mark it read. It is saved to your server filter or block list where that's safe, and otherwise as a Blesus rule; hand-written scripts are never rewritten

</details>

<details>
<summary><b>📁 Folder management</b></summary>

- Create, rename, delete folders; **empty trash** operation
- **Folder passwords** — PBKDF2-SHA256 (150 000 iterations, 256-bit key); per-folder lock with auto-lock timeout (0 / 5 / 15 / 30 / 60 / 240 minutes)
- **Unread numbers** on every folder. The number beside each account and on the app icon or browser tab counts the Inbox and your own folders, not Sent, Drafts, Trash, Junk, Archive or Gmail's copy folders
- Automatic detection of special folders (Inbox, Sent, Drafts, Trash, Junk, Archive)

</details>

<details>
<summary><b>🔔 Notifications</b></summary>

- Notifications for new messages when the window is unfocused; click one to open the email
- **Quiet hours** — suppress notifications between configurable start/end times (wraps past midnight)
- **Taskbar unread badge** (Windows app)

</details>

<details>
<summary><b>👥 Contacts &amp; address book</b></summary>

- Auto-populate contacts from message senders (interaction count + last-seen timestamp)
- Manually add / edit / delete contacts (name, email, phone, notes)
- **Contact groups** — named distribution lists; select a group in the composer to expand all members into To / Cc
- **CardDAV sync** — Nextcloud, iCloud, Fastmail, generic CardDAV; ETag-based diff (skips unchanged cards); vCard 3.0 and 4.0

</details>

<details>
<summary><b>🔑 Account management</b></summary>

- **Auto-discovery** by email domain — presets for Gmail, Outlook, Yahoo, iCloud, Fastmail, Zoho, AOL, GMX; generic guess for custom domains
- Manual IMAP / SMTP configuration (host, port, security)
- Per-account color (20 choices), display name, signature
- **Encrypted account backup / restore** — AES-GCM + Argon2 key derivation
- **Saved passwords stay out of the window** — the interface only holds a reference; the password is added by the app or server at login and only sent to the server it was saved for
- **Desktop:** the system keychain holds all secrets (Windows Credential Manager / macOS Keychain / Secret Service on Linux) — never stored as plaintext. Exporting passwords into a backup asks in a system dialog first

</details>

<details>
<summary><b>🎨 Look and layout</b></summary>

- **Three-pane layout** — folder sidebar · thread list · reading pane with resizable panels
- **Reading pane positions**: right sidebar, bottom drawer, or hidden
- **Density modes**: comfortable or compact; light / dark / black / system themes; six accent colors
- **Date headings** in the message list (Today, Yesterday, This week, …)
- **Category tabs**: All / People / Newsletters / Notifications (rule-based auto-categorization)
- **List filters**: all, unread only, has attachments; sort newest / oldest first
- **Starred view** — virtual cross-account inbox of all pinned threads
- **Context menu on threads**: archive, trash, star, mark read/unread, move to folder, snooze, spam, merge / split
- **Bulk actions** — checkbox + shift-click range select, or select all; archive, trash, star, mark read/unread on many at once
- Unsubscribe support — detects `List-Unsubscribe` header, mailto and RFC 8058 one-click HTTP
- Remote image policy — Never / Ask / Always; per-message allow banner
- Virtualized list rendering (react-virtuoso) for smooth performance at large mailbox sizes

</details>

<details>
<summary><b>🖥️ Desktop app only</b></summary>

- **System tray** — show / hide / quit
- **Single-instance** enforcement
- **Launch at login** and **close to tray** (optionally, the X button hides instead of quitting)
- **Auto-update** — checks GitHub Releases at startup and every few hours (can be turned off) and installs only when you say so; downloads are signature-checked
- **Data folder** — `blesus-files/` next to the executable on Windows, `~/.local/share/blesus/` on Linux and macOS
- Rotating log files (`logs/` in the data folder, max 2 MB × 5 files); open the logs folder from Settings

</details>

<details>
<summary><b>🌐 Self-hosted only</b></summary>

- **Accounts for several people**, invite links, storage limits and an admin page (changes to people and sign-up ask for the admin's password)
- **Two-step sign-in** and a list of signed-in devices
- **Background sync** and **scheduled send** with no browser open
- **Phones** — one screen at a time, a compose button, press and hold for menus, add to the Home Screen
- **Push notifications**, email (`mailto:`) links, **app lock**
- **Ask AI** — answers questions about your mail using a small model on your server
- Deploy files for HTTPS, a firewall, weekly updates, nightly encrypted backups and fail2ban

Details are in [server/README.md](server/README.md).

</details>

---

## 🎹 Keyboard shortcuts

These are the defaults; change any of them in Settings → Keyboard.

| Key | Action |
|-----|--------|
| `Ctrl+K` / `Cmd+K` | Command palette |
| `/` | Search |
| `j` / `↓`, `k` / `↑` | Next / previous conversation |
| `←` / `→` | Previous / next category tab |
| `Home` / `End` | First / last conversation |
| `Enter` / `o` | Open the first conversation |
| `u` / `Esc` | Back to the list / clear selection |
| `x` | Select or unselect |
| `Shift+J` / `Shift+K` | Extend selection |
| `c` | New message |
| `r` / `a` / `f` | Reply / reply all / forward |
| `e` | Archive |
| `#` / `Del` | Move to trash (permanent in Trash) |
| `z` / `Ctrl+Z` | Undo archive or delete |
| `s` / `*` | Toggle star |
| `!` | Mark as spam |
| `m` | Move to folder |
| `Ctrl+Q` / `Cmd+Q` | Quit (desktop) |

---

## 🚫 Out of scope (on purpose)

No cloud service, telemetry, analytics, calendar, task extraction or tracking
pixels. The desktop app has no AI. On a self-hosted server, Ask AI is optional
and runs on that server, so no mail is sent to an AI company.

---

## 📦 Download

Pre-built binaries are published on
[GitHub Releases](https://github.com/JMTDI/blesus/releases). Once installed,
Blesus offers newer releases itself (on Linux the `.deb` install asks for your
password).

> **macOS note:** Blesus is not signed with an Apple Developer ID, so Gatekeeper
> will show a warning the first time you open it. To allow the app after
> downloading the `.dmg`:
>
> 1. Open the `.dmg` and drag Blesus to **Applications** as usual.
> 2. Try to open Blesus — macOS will block it.
> 3. Go to **System Settings → Privacy & Security**, scroll down, and click
>    **"Open Anyway"** next to the Blesus entry.
> 4. Confirm the dialog that appears — Blesus will launch and the warning won't
>    appear again.
>
> Alternatively, remove the quarantine attribute from a terminal:
> ```bash
> xattr -d com.apple.quarantine /Applications/Blesus.app
> ```

> **Linux note:** Install the `.deb` package with:
> ```bash
> sudo dpkg -i blesus_*.deb
> sudo apt-get install -f   # install any missing dependencies
> ```
> After installation, Blesus should appear in your application menu (Activities /
> application launcher). You can also launch it from a terminal with `Blesus`.
>
> **System tray on Linux:** Blesus shows a system tray icon when your desktop
> supports it (requires `libayatana-appindicator3-1` or `libappindicator3-1`,
> installed automatically from the `.deb`). On GNOME you may need the
> [AppIndicator extension](https://extensions.gnome.org/extension/615/appindicator-support/)
> to see the tray icon. Without a working tray, the X button will quit the app
> instead of hiding it to the tray.

## 🔧 Build from source

Prerequisites:

- Node.js 22.18+ (the tests run TypeScript directly)
- Rust stable (via [rustup](https://rustup.rs))
- For the desktop app, the Tauri 2 system dependencies — see
  [tauri.app/start/prerequisites](https://tauri.app/start/prerequisites/)

```bash
git clone https://github.com/JMTDI/Blesus.git
cd Blesus
npm install
```

Desktop app:

```bash
npm run tauri dev          # development run
npm run tauri build        # production bundle (.exe / .msi / .AppImage / .deb)
```

Web app and server (no Tauri dependencies needed):

```bash
npx vite build -c vite.web.config.ts
cargo run --manifest-path server/Cargo.toml   # http://127.0.0.1:8080
```

Checks:

```bash
npx tsc --noEmit
npm test
cargo test --manifest-path core/Cargo.toml
cargo test --manifest-path server/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml
```

The release executable is at `src-tauri/target/release/Blesus.exe` (Windows)
or `src-tauri/target/release/blesus` (Linux/macOS). Installers land under
`src-tauri/target/release/bundle/`.

### Rebuilding during development

Use **only** `npm run tauri build` (or the convenience wrapper
`npm run relaunch`) to produce a runnable binary. **Avoid running
`cargo build` directly** — `cargo build` produces a *debug* binary at
`src-tauri/target/debug/Blesus.exe` that:

* is unoptimized (3× larger, noticeably slower);
* uses its own SQLite database at `src-tauri/target/debug/blesus-files/blesus.db`,
  separate from the release binary's database next to
  `src-tauri/target/release/Blesus.exe`. Launching the debug binary therefore
  looks like Blesus has "lost" your mail because it's reading a different
  (often stale or empty) DB.

The recommended dev iteration loop on Windows is:

```powershell
npm run relaunch              # kills any running Blesus, rebuilds frontend
                              # + Tauri release binary, launches the new exe
npm run relaunch:no-launch    # same, but stops before launching (useful
                              # immediately before `git commit`)
```

The wrapper script lives at `scripts/rebuild-and-launch.ps1` and is also
safe to invoke directly with `powershell -ExecutionPolicy Bypass -File ...`.

## 🚢 Deploying

- **A server:** [server/README.md](server/README.md) covers installing,
  updating and hardening it.
- **A desktop release:** see [Releasing](#releasing). Pushing to the repository
  releases nothing by itself.

## Releasing

Run the **Build** workflow from the Actions tab with the new version number.

Auto-update needs two things in place:

- The repository secret `TAURI_SIGNING_PRIVATE_KEY`, holding the private key
  that matches `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`
  (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if the key has one). Without it the
  release still builds, but installed copies won't see it.
- A safe backup of that key. If it is lost, existing installs can't be updated
  and users have to download a new build by hand.

## 📂 Repository layout

| Folder | What's in it |
|---|---|
| `src/` | The screens (React), shared by both; `src/web/` is what only the browser needs |
| `core/` | Mail engine and database, shared by both (Rust) |
| `src-tauri/` | The desktop app |
| `server/` | The web server |
| `deploy/`, `Dockerfile`, `docker-compose.yml`, `Caddyfile` | Running a server |
| `tests/` | Tests for the shared TypeScript |

## 🧱 Stack

Tauri 2 · Rust (async-imap, lettre, mail-parser, keyring, sqlx, axum) · React 19 ·
TypeScript · Tailwind v4 · TipTap · SQLite (FTS5) · Zustand · react-virtuoso.

## 🤝 Contributing

PRs welcome — bug fixes, features, accessibility, translations, and packaging work.

For security issues, please **don't** open a public issue — see
[SECURITY.md](SECURITY.md).

## 📄 License

Apache-2.0. See [LICENSE](LICENSE).

