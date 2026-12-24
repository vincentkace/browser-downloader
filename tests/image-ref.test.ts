import { describe, expect, it } from "vitest";
import { parseImageReference } from "../src/lib/image-ref";

describe("parseImageReference", () => {
  it("defaults Docker Hub official images to library/", () => {
    const parsed = parseImageReference("hello-world:latest");
    expect(parsed.registryHost).toBe("registry-1.docker.io");
    expect(parsed.repository).toBe("library/hello-world");
    expect(parsed.displayName).toBe("hello-world:latest");
  });

  it("supports explicit registries and digest references", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const parsed = parseImageReference(`ghcr.io/team/app@${digest}`);
    expect(parsed.registryHost).toBe("ghcr.io");
    expect(parsed.repository).toBe("team/app");
    expect(parsed.reference).toBe(digest);
    expect(parsed.tag).toBe("latest");
  });

  it("rejects invalid repository names", () => {
    expect(() => parseImageReference("Bad Name:latest")).toThrow();
    expect(() => parseImageReference("ghcr.io/Team/App:latest")).toThrow();
  });
});
