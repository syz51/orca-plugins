# Agent Fleet for Orca

Zero-fork Orca v2 plugin providing a live **Agent Board** fleet cockpit inside stock Orca:

- **Full-window main tab (`.fleet` custom editor + tab bar `+` → *Agent Fleet Dashboard*):** Left board rail (click any board to zoom in), top 5h/7d quota + fleet devices ribbon, and 2-column live canvas for running workers/judges, ongoing tasks, open asks with inline replies, ready queue, blocked tasks, and recent shipped PRs.
- **Compact right-sidebar panel (`whenHidden: "keep"`):** Narrow single-column companion beside active chats with `This repo` workspace focus and a `⤢ Full` button to jump to the main dashboard tab.
- **Bottom status bar:** Live `fleet` (`N active · M asks`, adaptive tone) and `quota` (`X% wk · Yh`) pills.
- **Zero fork / zero hooks:** Local `trusted-worker` calls `~/.cargo/bin/board --json` directly (reusing existing local board auth), registers no `contributes.hooks` and no `replaces` overrides.

## Install

```sh
orca plugin install syz51/orca-plugins
```

Approve the listed capabilities (`workspace:read`, `workspace:write`, `storage:own`, `settings:own`, `notifications:show`) when prompted by Orca.

## Verify

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```
