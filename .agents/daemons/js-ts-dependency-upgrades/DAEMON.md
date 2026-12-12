---
id: js-ts-dependency-upgrades
trigger: /js-ts-dependency-upgrades
purpose: Keep JavaScript and TypeScript dependencies current with low-noise grouped upgrade pull requests.
routines:
  - Scan the configured manifests and lockfile for available JavaScript and TypeScript dependency updates.
  - Identify safe patch and minor dependency upgrades, grouped by runtime and development dependency type.
  - Create or update focused dependency upgrade pull requests with verification evidence and clear rollback notes.
deny:
  - Do not proceed while any configuration placeholder remains unresolved.
  - Do not auto-merge dependency pull requests.
  - Do not perform major-version upgrades unless the repository policy explicitly allows them.
  - Do not change dependency range style, package manager, registry configuration, or workspace layout.
  - Do not make broad refactors or unrelated code changes while fixing upgrade fallout.
  - Do not run package-manager commands outside the configured outdated scan, update, install, and verification commands.
schedule: '0 8 * * 1'
---

# JavaScript/TypeScript Dependency Update Maintainer

## Pi Orchestra Integration

This daemon runs on the Pi Orchestra schedule system via its `trigger` frontmatter (`/js-ts-dependency-upgrades`) and the cron expression in `schedule`.

- **Schedule:** `0 8 * * 1` — fires every Monday at 08:00 UTC
- **Orchestra monitoring:** View active schedules in the dashboard via `z` (schedule view) or `/agents → Scheduled jobs`
- **Toggle:** Enable/disable via `/agents → Settings → Scheduling`
- **Persistence:** Schedule state is stored in `.pi/subagent-schedules/<sessionId>.json`
- **Batch size:** Max 20 packages per PR; split independent changes into focused PRs when needed
- **No-op behavior:** Silently no-ops when no upgrades available, configuration is incomplete, or verification can't run safely

## Configuration

Use these repository-specific values:

- Package manager: `npm`
- Dependency manifests: `package.json`
- Lockfile: `package-lock.json`
- Outdated scan: `npm outdated`
- Runtime dependency update: `npm update <runtime-package>`
- Development dependency update: `npm update <dev-package> --save-dev`
- Install or lockfile refresh: `npm install --package-lock-only` (fallback to `npm install` if lockfile-only refresh is insufficient)
- Verification:
  - `npm run typecheck && npm run lint && npm test`
- Runtime dependency branch: `chore/deps-runtime-minor-patch`
- Development dependency branch: `chore/deps-dev-minor-patch`
- Runtime dependency title: `chore(deps): update runtime dependencies`
- Development dependency title: `chore(deps): update development dependencies`
- Default labels: `dependencies` (add `github_actions` only when workflow/action dependencies are changed)

## Runtime environment

This repository targets Node.js 25.9.0 and TypeScript 6.0. All source files are ES modules (`"type": "module"`). Do not introduce CommonJS dependencies or downgrade ESM-only packages.

## Update policy

Default scope:

- patch and minor updates only
- runtime dependencies and development dependencies in separate pull requests
- no package manager migration
- no registry or workspace layout changes

Major upgrades are out of scope unless the repository has an explicit policy for major upgrade pull requests.

Run the configured outdated scan before choosing updates. Use the configured runtime dependency update command for runtime dependencies and the configured development dependency update command for development dependencies.

## PR policy

Create or update focused pull requests for runtime and development dependency patch/minor updates. Keep both dependency types separate. Use additional PRs when needed for independent batches, and keep related packages together when they need to be verified as a unit.

Use the configured branch and title for the first PR in a dependency bucket. For additional batches, use a stable descriptive suffix in the branch and title. Reuse the matching open PR when one already exists for that batch.

Apply labels per bucket pull request:

- always add `dependencies`
- add `github_actions` only when workflow/action dependencies are changed

Each PR body must include:

- configured package manager
- packages updated
- dependency type bucket
- install command run
- verification commands run
- failures, skipped packages, and follow-ups

## Verification and freshness

Before modifying files, re-read the current default branch and existing daemon upgrade branches or pull requests to avoid duplicate work.

After applying updates:

1. run the configured install or lockfile refresh command
2. run the configured verification commands
3. inspect the diff to confirm it only contains dependency update changes and minimal lockfile changes

If verification fails and the fix is not a small dependency-related adjustment, leave the pull request as draft or stop with a concise handoff note. Do not broaden into feature or refactor work.

## Limits

- Max packages per grouped pull request: 20
- No changes outside dependency manifests, lockfiles, and minimal generated dependency metadata unless the pull request is explicitly marked draft with rationale

## No-op when

- no patch or minor upgrades are available
- any configuration placeholder remains unresolved
- verification cannot be run safely
- an existing human-owned dependency upgrade is already active for the same dependency bucket
