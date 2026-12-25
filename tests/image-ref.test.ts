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

  it("parses the Tencent Cloud TCR sandbox registry", () => {
    const parsed = parseImageReference(
      "cube-sandbox-cn.tencentcloudcr.com/cube-sandbox/cube-egress:v0.9.1"
    );
    expect(parsed.registryHost).toBe(
      "cube-sandbox-cn.tencentcloudcr.com"
    );
    expect(parsed.repository).toBe("cube-sandbox/cube-egress");
    expect(parsed.reference).toBe("v0.9.1");
  });

  it("parses the Tencent Cloud TCR sandbox image registry", () => {
    const parsed = parseImageReference(
      "cube-sandbox-image.tencentcloudcr.com/cube-sandbox/image:v1"
    );
    expect(parsed.registryHost).toBe(
      "cube-sandbox-image.tencentcloudcr.com"
    );
    expect(parsed.repository).toBe("cube-sandbox/image");
    expect(parsed.reference).toBe("v1");
  });

  it("rejects invalid repository names", () => {
    expect(() => parseImageReference("Bad Name:latest")).toThrow();
    expect(() => parseImageReference("ghcr.io/Team/App:latest")).toThrow();
  });
});
