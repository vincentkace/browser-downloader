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

  it("creates stable branch-specific clone directories", () => {
    expect(cloneDirectory("host-owner-repo", "feature/login")).toBe(
      "/clones/host-owner-repo-branch-feature%2Flogin"
    );
  });
});
