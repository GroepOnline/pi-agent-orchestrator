# Agent Reference — pi-agent-orchestrator

Detailed conventions, common mistakes, module map, and Cursor Cloud instructions moved out of root `AGENTS.md` to keep the L0 repo contract lean.

## Dashboard and motion notes

The v2 dashboard rewrite has shipped. Files under `docs/handoff/v2-refactor/` are a historical archive; prefer `src/ui/` and `docs/PERFORMANCE.md` as SSOT.

- Keep dashboard animation glyphs single-cell unless a renderer explicitly reserves a fixed multi-cell width.
- Use ANSI-aware helpers (`visibleWidth`, `padAndTruncate`, `fastTruncate`) instead of native string padding on colored content.
- Assign motion deterministically so agent rows do not change style between renders; prefer semantic motion roles (`header`, `queue`, `handoff`, `swarm`, `tool`).
- Preserve responsive rendering at 60, 80, 100, and 140 terminal columns; add focused tests for frame wrapping, deterministic assignment, width safety, and responsive column selection.

## Adding built-in agents or settings

- New agent type: update `src/default-agents.ts` + `test/default-agents.test.ts` + `README.md`.
- New menu-editable setting: add one descriptor in `src/ui/settings-schema.ts` (`buildSettingEntries`; `persist: false` for session-only), then update `src/settings.ts` (interface + sanitize) if it persists. For persistent snapshot-visible settings, update `buildSettingsSnapshot` in `src/ui/settings-snapshot.ts`, and update `docs/api-reference.md`.

## Common mistakes

1. **YAML boolean strings:** `js-yaml` may parse `handoff: true` as `"true"`. Always use `parseBooleanOptional` / `parseBooleanWithDefault` in `src/custom-agents.ts`.
2. **ESM `.js` extensions:** All TS imports must use `.js` extensions (`import { x } from "./foo.js"`).
3. **Type-only imports:** Use `import type { Foo }` when all imports from a module are types; use inline `import { type Foo, bar }` when mixing types and values.
4. **Host platform deps (`@earendil-works/pi-*`):**
   - Category A (`@earendil-works/pi-tui`): never import directly; mirror types locally in `src/ui/tui-shim.ts`.
   - Category B (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`): use `import type` for type-only imports; use explicit runtime imports for required host bindings such as `defineTool`, `getAgentDir`, and `parseFrontmatter`.
   - Category C (`@groeponline/context-mode`): optional peer gated behind dynamic feature detection in `src/context-mode-bridge.ts`.
5. **Windows schedule tests:** `test/schedule.test.ts` and `test/schedule-store.test.ts` are known-flaky on Windows temp-dir races; Windows is excluded from the compatibility matrix rather than covered by `continue-on-error`.
6. **Biome config:** ESLint/Prettier are removed; Biome formatter is disabled (`biome.json`), double quotes are enforced (`npm run lint` / `npm run lint:fix`).
7. **Test mocks:** Avoid `as any` on `AgentRecord` and similar types; copy full shapes from `src/types.ts`. Test files live in `test/*.test.ts` (Vitest).
8. **Benchmarks:** Assert with `expect(elapsed).toBeLessThan(threshold)` instead of `console.log` + `toContain`.
9. **Settings persistence:** Persist to `.pi/subagents.json` (project) or `$PI_CODING_AGENT_DIR/subagents.json` (global), not `package.json` or `.pi/subagent-settings.json`.
10. **Map/Set order:** Rely on insertion order for deterministic UI output; do not sort agent lists.
11. **Conventional commits:** `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:` (no `feat!`; use `BREAKING CHANGE:` footer).

## Compound Engineering overlay

Keep the repo overlay CLI-portable. The native Cursor plugin is Cursor-only fallback when this overlay is absent; Pi never enables it, never spawns `cursor-agent`, and never copies Cursor Task slugs such as `cursor-grok-*` (`.compound-engineering/README.md`, `.cursor/settings.json`).

## Architecture map

- `src/agent-types.ts`: permission model (base tools -> parent restrictions -> partition filter -> disallow floor)
- `src/agent-runner.ts`: spawn -> build context -> create session -> run loop
- `src/index.ts`: extension entry (`./dist/index.js` via `package.json` -> `pi.extensions`), command registration, batch/group coordination
- `src/ui/agent-dashboard.ts`, `agent-top-renderer.ts`, `agent-widget*.ts`, `dashboard/schedules-section.ts`, `settings-schema.ts`: interactive TUI dashboard and settings menu
- `src/swarm-join.ts`, `src/schedule.ts`, `src/schedule-store.ts`, `src/notification-hub.ts`: swarm join, cron schedules (`.pi/subagent-schedules/`), completion notifications

See `docs/architecture.md` and `docs/api-reference.md` for full details.

## Hooks

Hooks are opt-in after install: run `npm run setup:hooks`. The pre-commit hook runs Biome/typecheck only; the pre-push hook runs the full test suite. If a slow or flaky test forces `git push --no-verify`, document the reason in the commit body and run the full verification locally before merge evidence.

## Rollout and dependency signals

- Package publication target: npmjs.org (`@groeponline/pi-agent-orchestrator`).
- Rollout targets: update **sofie** from the local checkout/path install and **jan** from the npm package. Do not treat deprecated `chefgroep-vps`/`chefgroep`, expected-offline `weg54`, or unrelated scan/monitor hosts as active orchestrator rollout targets; use live `tailscale status` before fleet claims.
- On hosts where `~/.npmrc` scopes `@groeponline` to GitHub Packages (notably older jan caps), pass `--@groeponline:registry=https://registry.npmjs.org`.
- Dependency CVE merge evidence comes from `dependency-review` in `Required CI gate` plus Dependabot, not Super-Linter Trivy; `VALIDATE_TRIVY` must not become a required merge signal.

## Cursor Cloud & release notes

- Environment: `.cursor/environment.json`, `.cursor/Dockerfile` (`node:22.22.3-bookworm`, keep the Dockerfile tag+digest, `.nvmrc`, and `package.json` `engines.node` in sync). Treat `.nvmrc` as the minimum: accept compliant ambient Node and install the exact version only when ambient Node is missing or older; do not hardcode NVM or daemon paths.
- The Dockerfile and install path keep system packages and `google-chrome-stable` current for computer-use verification.
- The install script attempts to align the global Pi CLI with the locked host version; alignment failure emits a warning and does not stop installation. The smoke uses the executable `node_modules/.bin/pi` first, then `pi` on `PATH`. The credential-free host smoke is `pi --mode rpc --no-session -e ./dist/index.js` and proves the built extension loads without a model API key.
- Cloud scripts: `bash scripts/cursor-cloud-install.sh`, `npm run verify:cloud`, `bash scripts/cursor-cloud-smoke.sh`, `bash scripts/cursor-cloud-artifacts.sh` (never use `npm run screenshots` for review artifacts — it overwrites tracked `docs/images/dashboard_preview.svg`). Artifact generation must not introduce drift relative to the pre-run checkout: the script compares porcelain status and the tracked diff against HEAD before and after generation. It does not require an initially clean working tree.
- Merge readiness: branch-protection required checks are `Required CI gate` (includes `dependency-review`) and `Quality gate`; Super-Linter `Lint Code Base` is advisory.
- Showcase media lives in sibling repo `GroepOnline/pi-agent-orchestrator-assets` (`npm run assets:link` or `ORCHESTRATOR_MEDIA_DIR`).
