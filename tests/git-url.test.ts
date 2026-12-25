import { describe, expect, it } from "vitest";
import { cloneDirectory, parseGitUrl } from "../src/lib/git-url";

describe("parseGitUrl", () => {
  it("normalizes GitHub shorthand", () => {
    const parsed = parseGitUrl("octocat/Hello-World");
    expect(parsed.url).toBe("https://github.com/octocat/Hello-World.git");
    expect(parsed.host).toBe("github.com");
    expect(parsed.repoName).toBe("Hello-World");
  });

  it("rejects credentials embedded in URLs", () => {
    expect(() => parseGitUrl("https://user:pass@github.com/a/b.git")).toThrow(
      /不要把账号密码/
    );
  });

  it("rejects non-HTTPS URLs", () => {
    expect(() => parseGitUrl("http://github.com/a/b.git")).toThrow(/HTTPS/);
  });

  it("parses an explicitly allowed bydauto-gitpub HTTP URL", () => {
    const parsed = parseGitUrl(
      "http://183.238.10.188:9443/ke.jinhong/portal-client-tauri",
      {
        allowInsecureHttp: true,
        defaultOrigin: "https://gcyim.byd.com:9443"
      }
    );
    expect(parsed.origin).toBe("http://183.238.10.188:9443");
    expect(parsed.host).toBe("183.238.10.188:9443");
    expect(parsed.segments).toEqual([
      "ke.jinhong",
      "portal-client-tauri"
    ]);
  });

  it("normalizes bydauto-gitpub shorthand against the configured origin", () => {
    const parsed = parseGitUrl("ke.jinhong/portal-client-tauri", {
      allowInsecureHttp: true,
      defaultOrigin: "https://gcyim.byd.com:9443"
    });
    expect(parsed.url).toBe(
      "https://gcyim.byd.com:9443/ke.jinhong/portal-client-tauri.git"
    );
  });

  it("creates stable branch-specific clone directories", () => {
    expect(cloneDirectory("host-owner-repo", "feature/login")).toBe(
      "/clones/host-owner-repo-branch-feature%2Flogin"
    );
  });
});
