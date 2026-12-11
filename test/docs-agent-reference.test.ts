import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const reference = readFileSync("docs/agents-reference.md", "utf8").replace(/\s+/g, " ");

describe("agent reference documentation", () => {
  it("preserves the hook contract moved out of AGENTS.md", () => {
    expect(reference).toContain(
      "Hooks are opt-in after install: run `npm run setup:hooks`.",
    );
    expect(reference).toContain(
      "The pre-commit hook runs Biome/typecheck only; the pre-push hook runs the full test suite.",
    );
  });

  it("preserves rollout and package-registry facts", () => {
    expect(reference).toContain(
      "Package publication target: npmjs.org (`@groeponline/pi-agent-orchestrator`).",
    );
    expect(reference).toContain(
      "Rollout targets: update **sofie** from the local checkout/path install and **jan** from the npm package.",
    );
    expect(reference).toContain(
      "On hosts where `~/.npmrc` scopes `@groeponline` to GitHub Packages (notably older jan caps), pass `--@groeponline:registry=https://registry.npmjs.org`.",
    );
  });

  it("preserves the dependency review signal boundary", () => {
    expect(reference).toContain(
      "Dependency CVE merge evidence comes from `dependency-review` in `Required CI gate` plus Dependabot, not Super-Linter Trivy; `VALIDATE_TRIVY` must not become a required merge signal.",
    );
  });

  it("preserves the Cursor Cloud runtime contract", () => {
    expect(reference).toContain(
      "keep the Dockerfile tag+digest, `.nvmrc`, and `package.json` `engines.node` in sync",
    );
    expect(reference).toContain(
      "The Dockerfile and install path keep system packages and `google-chrome-stable` current for computer-use verification.",
    );
    expect(reference).toContain(
      "The install script attempts to align the global Pi CLI with the locked host version; alignment failure emits a warning and does not stop installation.",
    );
    expect(reference).toContain(
      "The smoke uses the executable `node_modules/.bin/pi` first, then `pi` on `PATH`.",
    );
    expect(reference).toContain(
      "The credential-free host smoke is `pi --mode rpc --no-session -e ./dist/index.js` and proves the built extension loads without a model API key.",
    );
    expect(reference).toContain(
      "Artifact generation must not introduce drift relative to the pre-run checkout: the script compares porcelain status and the tracked diff against HEAD before and after generation.",
    );
    expect(reference).toContain(
      "It does not require an initially clean working tree.",
    );
  });
});
