import { describe, expect, it } from "vitest";
import packageJson from "../showcase/remotion/package.json";

describe("remotion showcase package alignment", () => {
  it("keeps lockstep Remotion packages on the same version", () => {
    expect({
      cli: packageJson.dependencies["@remotion/cli"],
      googleFonts: packageJson.dependencies["@remotion/google-fonts"],
      remotion: packageJson.dependencies.remotion,
    }).toEqual({
      cli: "4.0.549",
      googleFonts: "4.0.549",
      remotion: "4.0.549",
    });
  });
});
