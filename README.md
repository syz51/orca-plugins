# Agent Fleet for Orca

Zero-fork Orca v2 plugin providing a live **Agent Board** fleet cockpit inside stock Orca:

- **Full-window main tab (`.fleet` custom editor + tab bar `+` → *Agent Fleet Dashboard*):**
  - Left board rail (`All Fleet`, `Needs You` with Open/Answered/All history, `Search All`, `Runs & Logs`, `Quota & Fleet` with active file leases, active/paused boards, and `board-feedback` inbox).
  - Full 5-tier per-board operator tabs matching `agent-board` (**Up Next** Top-20 dispatch frontier, **Proposals** & manual queue, **Backlog** ready >20 + waiting on blockers/scheduled `not_before`, **Icebox** cooled tasks, and **Closed** shipped + dropped) with priority/text/deep-search filtering and collapsible board goal/config.
  - Fleet-wide quick search (top bar + `/` shortcut) searching titles, bodies, acceptance criteria, notes, done/dropped, and Icebox with matched snippets and instant task-ID jump.
  - Structured **Run Log Drawer** (`board logs`), enriched **Task Detail Drawer** (relations, runs, evidence, notes), and inline ask replies / steer / cancel / surface controls.
- **Compact right-sidebar panel (`whenHidden: "keep"`):** Narrow single-column companion beside active chats with `This repo` workspace focus and a `⤢ Full` button to jump to the main dashboard tab.
- **Bottom status bar:** Live `fleet` (`N active · M asks`, adaptive tone) and `quota` (`X% wk · Yh`) pills.
- **Zero fork / zero hooks:** Local `trusted-worker` calls `~/.cargo/bin/board --json` directly (reusing existing local board auth), registers no `contributes.hooks` and no `replaces` overrides.

## Install

```sh
orca plugin install syz51/orca-plugins
```

Approve the listed capabilities (`workspace:read`, `workspace:write`, `storage:own`, `settings:own`, `notifications:show`) when prompted by Orca.

## Verify

Run the full verification suite (`orca plugin validate/check/inspect/test` plus self-bootstrapping TypeScript typecheck):

```sh
bun run verify
```

Or run individual checks:

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin inspect . --json
orca plugin test . --json
bun run typecheck
```

`bun run typecheck` runs `bun install --frozen-lockfile` (when `node_modules` is missing or behind `bun.lock`) and `orca plugin types .` before `bunx --bun tsc --noEmit`, so it works in a fresh worktree without hitting `TS5083`.
