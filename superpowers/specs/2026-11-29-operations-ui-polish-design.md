# Operations UI polish — Automation, Scripts, Payout

## Intent

The three Operations pages work, but they do not read as one designed suite. The
fleet rail is long and unsorted by intent, automation is one dense form, scripts
are mostly empty space around a large add form, and payout gives a huge empty
claims panel the same weight as the payment controls.

This is a focused polish, not a dashboard rebrand. Keep the existing dark purple
visual language, tokens, data and behaviour. Make the three pages easier to scan
and quicker to operate.

## Goals

- Make the selected bot obvious, and make a 25-bot fleet searchable.
- Separate automation modules from advanced tuning; only show the save bar when
  there are real changes.
- Make scripts list-first, with aliases as a separate, equally clear section.
- Make payout led by money state and claims, with the pay action easy to reach.
- Use consistent card headers, spacing, empty states and status language.
- Work at 1440px and stack cleanly below 860px.

## Non-goals

- No new backend endpoints or changes to payout/script/automation behaviour.
- No new UI framework, icon library or font dependency.
- No redesign of Overview, Servers, Scoreboard, Proxies or Bot Profile.
- No light theme in this pass.

## Constraints

- Preserve all existing `data-action`, `data-field`, form names and API payloads.
- Keep the current SVG icon sprite and CSS variables.
- Existing user-modified `dashboard/bot-options.js`, `dashboard/chat-text.js` and
  untracked `dashboard/scoreboard-compat.js` must not be overwritten.
- Keep the panel-only README rule: no terminal-bot or CLI sections.

## Chosen approach

**Focused polish** — restructure only the three Operations views and their shared
Operations styles. The alternative light theme was rejected because it would feel
separate from the rest of the panel; a full refresh was rejected as too large for
the request.

## Design

### Shared Operations shell

- Fleet rail gets a compact search field, a running/all count, and denser bot
  rows. Selected bot gets a clear left accent and status chip.
- Main column gets a page-level summary strip: selected bot, status, server and
  the primary action for that page.
- Cards use one header pattern: icon, title, short subtitle, optional status pill.
- Empty states become small, purposeful cards with one action, not large blank
  panels.

### Automation

- Header: bot avatar/name, server, running/stopped pill, `Open bot` link.
- Modules: six switches grouped into `Farming`, `Combat`, `Utility`; each group
  is a card with a one-line description and two-column switch rows.
- Advanced fields: collapsed `<details>` section for bone slot/delay, mine block
  and radius, TPA target/mode, spawner/chest coordinates, auth mode and webhook.
- Save bar stays sticky at the bottom and only appears when the draft is dirty.
- Keep all field names and the existing save/discard actions.

### Scripts

- Header: selected bot, script count, `Start / Stop / Reload` actions.
- Two-column layout on wide screens: `Scripts` list (wider) and `Aliases`
  (narrower). On mobile they stack.
- Script rows: type chip, name, schedule/trigger, action preview, cooldown, then
  enable/delete icon buttons.
- `New script` and `New alias` forms live in collapsible cards so the lists lead.
- Empty states explain what a script/alias does and point at the add action.

### Payout

- KPI strip: balance, total paid, per payout, payer bot + online state.
- Main grid: claims table wider; right rail has `Pay a player` first, then
  `Payout settings`, then the Discord bridge.
- Claims get status filter chips (`All / Queued / Paid / Failed`) and a compact
  empty state. Existing claim data and status pills are reused.
- `Send payout` is the primary action; settings save is secondary.
- Keep the existing payout update/pay/Discord form field names and actions.

## Verification

- Run the dashboard test suite.
- Render the three views in headless Chromium at 1440px and 390px.
- Check selected-bot state, dirty save bar, script/alias empty states, payout
  empty state, and that existing actions still post the same payloads.
