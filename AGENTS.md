# AGENTS.md: working on remote-omp

Rules and the verification loop for coding agents (and humans) changing this repo. To **install** it, see [INSTALL.md](INSTALL.md).

## Map

| Path | What | Runs in |
|---|---|---|
| `src/extension/` | OMP extension: `/remote on` · streams session events · executes phone commands (`controller.ts` is the logic, `index.ts` the OMP glue) | every OMP TUI session, via the shim `~/.omp/agent/extensions/remote-omp.ts` |
| `src/protocol/` | NDJSON messages over the unix socket (`messages.ts`), build fingerprint, paths | both sides |
| `src/daemon/` | launchd process: session registry, Telegram cards (`telegram/`), HTTP API + static files (`http/api.ts`), tunnel watch, usage, Mac stats, STT, uploads | `com.remote-omp.daemon` |
| `src/miniapp/` | the phone UI: `app.js`, `style.css`, `index.html`; no framework, no build | the user's phone (Telegram iOS/Android web view) |
| `test/` | `bun test`; `test/e2e/` drives the real Mini App + daemon handler in headless Chrome as an iPhone | your machine |

## Verify

```sh
bun run check          # every test incl. phone e2e (~45 s), tsc, node --check on app.js
bun test <file> -t <name>
```

- The pre-commit hook (`git config core.hooksPath .githooks`) runs `bun run check`. Never commit with `--no-verify`.
- **Every change the phone can see** adds or updates a flow test in `test/e2e/miniapp.test.ts`, written as a thing the user does ("swipe right goes back…").
- **A new test must fail on the old code.** Prove it: `git stash push -q -- src && bun test <file>; git stash pop -q`.
- The e2e fixture (`test/e2e/fixture.ts`) is shared across a describe block. Use unique session ids, and restore anything you change.
- For visual checks, write a throwaway `test/e2e/zz-shot.test.ts` that screenshots to `/tmp`, look at the image, then delete the file.
- Live checks run against a throwaway OMP (for example in `tmux`), never someone's real sessions.

## What a change needs to take effect

| Changed | Then |
|---|---|
| `src/miniapp/*` | Reopen the Mini App. The daemon serves the files from disk, live, so land a multi-step `app.js` change in **one** edit, or phones load a half-written file. |
| `src/daemon/*` | `launchctl kickstart -k gui/$(id -u)/com.remote-omp.daemon` |
| `src/extension/*`, `src/protocol/*` | Each OMP session: quit, `omp -r`, `/remote on`. Until then the app labels the session "runs older remote code" (build fingerprint mismatch). |

## Mini App rules

- Build DOM only with `h()`; never `innerHTML`. SVG strings go through `DOMParser` + `importNode`.
- No `window.prompt` or `confirm`: use `confirmAction` (Telegram's `showConfirm`).
- Inputs are at least 16 px (iOS zooms otherwise). Outbound text goes through `redact()`.
- Icons are monochrome masked SVG or CSS shapes, never colour emoji.
- Keep the chip row short (it must fit without sideways scrolling; an e2e test checks). Secondary actions go in the Controls sheet.
- **iOS taps:** a button that must work while the keyboard is up uses `tapButton()`. iOS drops taps when the page changes mid-tap, cancels pointers when the finger drifts, and fires a click after a long press.
- **Telegram iOS** injects `user-select:none` on everything. `style.css` re-enables selection for chat text with `!important`. The native selection is painted white, so `drawSelection()` draws its own.

## OMP extension facts (19.4+)

- Only a **command** context (the `/remote on` handler's) can `newSession()` or `switchSession()`. The extension keeps it after the handler returns.
- The factory re-runs for every subagent session (`ctx.agent.kind === 'sub'`). Shared state must live at module level.
- `tool_call` handlers fail closed after 30 s. Extensions cannot answer tool approval prompts.
- While compacting, `isIdle()` is true, but a prompt sent then is held until the compaction ends. Treat it as busy.
- Session files store images as `blob:sha256:…`, but at runtime the branch has them inline. The hello `history` line must stay under the socket's 4 MB line limit.

## Style

- Comments and commit bodies explain **why** in plain words: the user-visible symptom and the cause, not a change log.
- Conventional commit subjects (`fix(miniapp): …`, `feat(daemon): …`).
- Fix causes at the layer they live in. No defensive code for states that cannot happen.
