<!--
Thanks for opening a pull request.

For non-trivial changes, please make sure an issue exists describing the
problem before submitting code, so the scope can be discussed first.

Fill in the sections below. Delete sections that don't apply.
-->

## What

<!-- One-paragraph description of the change. -->

## Why

<!-- The problem being solved, the user-visible benefit, or the issue
this fixes. Link to the issue with `Fixes #123` if applicable. -->

## How

<!-- Brief overview of the approach. Mention any files or modules with
non-obvious touchpoints. -->

## Test plan

<!-- Concrete steps a reviewer can run to verify the change. Include both
the happy path and any edge cases you considered. A change to the shared
screens or `core/` affects the desktop app and the server. -->

- [ ] `npx tsc --noEmit` and `npm test` pass
- [ ] `cargo test` passes for what changed (`core/`, `server/`, `src-tauri/`)
- [ ] Manual smoke test (desktop, web, or both): <describe>

## Screenshots

<!-- For UI changes, before/after screenshots or a short clip. -->

## Checklist

- [ ] I have not added telemetry, tracking pixels, a cloud service, or AI that
      sends mail off the user's own machine.
- [ ] I have updated `README.md` or `server/README.md` if behaviour or setup
      changed.
- [ ] No credentials, real domains or third-party PII appear in the diff.
