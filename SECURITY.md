# Security policy

Blesus is an email client, run as a desktop app or as a self-hosted web app. It
handles IMAP and SMTP credentials, system keychain entries, a server's accounts
and saved passwords, message content and attachments. We take security issues
seriously.

## Reporting a vulnerability

**Do not open a public GitHub issue.** Instead, send a private report to:

> **1mailnet4u@gmail.com**

Include:

- Affected version (Settings → About) or commit hash.
- Desktop app or server, and the OS and version (and browser, for the web app).
- A description of the vulnerability and its impact.
- Steps to reproduce or a proof of concept (please do not include real
  credentials or third-party PII).
- Any suggested mitigation.

You can expect:

- An acknowledgement within **3 working days**.
- A status update within **7 working days** with our triage assessment.
- A fix or mitigation plan published in a security advisory once the
  issue is resolved.

We treat coordinated disclosure as the default. If you publish details
before a fix is available, we may not be able to credit you in the
advisory.

## Supported versions

Until v1.0 ships, only the **latest released version** of the desktop app and
the **latest commit on `main`** of the server are supported. After v1.0, we will
publish a support window in this document.

## Scope

In scope:

- The Blesus desktop application (Rust backend, React frontend, packaged
  binaries on GitHub Releases).
- The Blesus web server and web app, including its accounts, sign-in and
  separation between users.
- Any official build, deploy script or installer published from this
  repository.

Out of scope:

- Vulnerabilities in third-party dependencies for which a fix is already
  available upstream — please report those upstream and let us know so
  we can bump the version.
- Email server-side issues at IMAP/SMTP providers.
- Phishing or social-engineering attacks against users that don't exploit
  a flaw in Blesus itself.
- Someone's own server, its operating system and how it was set up. Please
  don't test against servers you don't run.

By design, whoever runs a server can read its users' mail and passwords.

## Coordinated disclosure

Please give us a reasonable window to ship a fix before any public
disclosure. We aim to publish a security advisory and a fix in the same
release.
