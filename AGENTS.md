# AGENTS.md — pi-agent-orchestrator

Pi coding-agent host extension (`@groeponline/pi-agent-orchestrator`, ESM only, entry `./dist/index.js` in `package.json` -> `pi.extensions`). Orchestrates autonomous sub-agents: spawn lifecycle, permission inheritance, parent context injection, handoff JSON, schedules, swarm join, and TUI dashboard.

Global rules (authority, worktree layout, live-first `tailscale status` fleet discovery, secrets, GitHub identity, Compound Engineering overlay) live in `~/AGENTS.md` and `~/.agents/PLAYBOOK.md`.

## Repo invariants

- **Spawn config SSOT:** Agent definitions resolve through `src/default-agents.ts` (built-ins: `Explore`, `Plan`, `Analysis`, `general-purpose`) -> `.pi/agents/<name>.md` -> `src/custom-agents.ts`; runtime settings persist separately in `.pi/subagents.json` through `src/settings.ts`.
- **Host platform deps:** Never import `@earendil-works/pi-tui` directly (mirror in `src/ui/tui-shim.ts`). For `@earendil-works/pi-{coding-agent,ai,agent-core}`, use `import type` for type-only imports and explicit runtime imports for required bindings such as `defineTool`, `getAgentDir`, and `parseFrontmatter`. Gate optional peer `@groeponline/context-mode` in `src/context-mode-bridge.ts`.
- **Compound Engineering:** Keep the repo overlay CLI-portable; Pi never enables the native Cursor plugin, never spawns `cursor-agent`, and never copies Cursor Task slugs such as `cursor-grok-*` (`.compound-engineering/README.md`, `.cursor/settings.json`).
- **Strict TS/ESM/Biome:** Explicit `.js` import extensions, double quotes, Biome check only (`formatter.enabled: false`; no ESLint/Prettier), parse YAML booleans via `parseBooleanOptional`/`parseBooleanWithDefault`, preserve `Map`/`Set` insertion order.
- **Dashboard & artifacts:** Use ANSI-aware width helpers (`visibleWidth`, `padAndTruncate`, `fastTruncate`) and single-cell glyphs; keep responsive at 60/80/100/140 cols. Never run `npm run screenshots` for review artifacts (use `bash scripts/cursor-cloud-artifacts.sh`).
- **Merge gates:** Required checks are `Required CI gate` and `Quality gate` (Super-Linter `Lint Code Base` is advisory). Check live fleet via `tailscale status` before rollout; never target retired hosts.

## Verification

```bash
npm run typecheck && npm run lint && npm test   # full verification (tests live in test/*.test.ts)
npm run lint:fix                                # auto-fix Biome warnings
npm run verify:cloud                            # Cursor Cloud verification gate
```

## Deep references

- Detailed common mistakes, module map, settings/agent extension steps, and Cursor Cloud notes: `docs/agents-reference.md`
- Architecture & API: `docs/architecture.md`, `docs/api-reference.md`, `docs/PERFORMANCE.md`
