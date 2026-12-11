import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const reference = readFileSync("docs/agents-reference.md", "utf8");

describe("agent reference documentation", () => {
  it("preserves the hook contract moved out of AGENTS.md", () => {
    expect(reference).toContain("pre-commit");
    expect(reference).toContain("pre-push");
    expect(reference).toContain("npm run setup:hooks");
  });

  it("preserves rollout and package-registry facts", () => {
    expect(reference).toContain("sofie");
    expect(reference).toContain("jan");
    expect(reference).toContain("--@groeponline:registry=https://registry.npmjs.org");
  });

  it("preserves the dependency review signal boundary", () => {
    expect(reference).toContain("dependency-review");
    expect(reference).toContain("Dependabot");
    expect(reference).toContain("VALIDATE_TRIVY");
  });

  it("preserves the Cursor Cloud runtime contract", () => {
    expect(reference).toContain(".nvmrc");
    expect(reference).toContain("Dockerfile");
    expect(reference).toContain("google-chrome-stable");
    expect(reference).toContain("pi --mode rpc --no-session -e ./dist/index.js");
    expect(reference).toContain("clean working tree");
  });
});
