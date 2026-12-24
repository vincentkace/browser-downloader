export interface ParsedGitUrl {
  url: string;
  origin: string;
  host: string;
  repoName: string;
  safeId: string;
  segments: string[];
}

export function parseGitUrl(input: string): ParsedGitUrl {
  let value = input.trim();
  if (!value) throw new Error("请填写 Git HTTPS 仓库地址。");

  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    value = `https://github.com/${value}.git`;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("输入错误：请填写完整的 HTTPS Git 仓库地址。");
  }
  if (url.protocol !== "https:") {
    throw new Error("地址错误：只允许 HTTPS 仓库，避免凭据明文传输。");
  }
  if (url.username || url.password) {
    throw new Error("安全提示：不要把账号密码写进仓库 URL，请使用下方的凭据输入框。");
  }

  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "") + ".git";
  const segments = url.pathname.split("/").filter(Boolean);
  if (!url.hostname || segments.length < 2) {
    throw new Error("地址错误：应类似 https://github.com/owner/repo.git。");
  }

  const repoName = segments.at(-1)!.replace(/\.git$/i, "");
  const safeId = `${url.hostname}-${segments.join("-")}`.replace(/[^a-zA-Z0-9._-]/g, "_");
  return {
    url: url.href,
    origin: url.origin,
    host: url.host,
    repoName,
    safeId,
    segments
  };
}

export function cloneDirectory(safeId: string, branch = ""): string {
  const branchKey = branch.trim() ? `-branch-${encodeURIComponent(branch.trim())}` : "";
  return `/clones/${safeId}${branchKey}`;
}

export function cloneLabel(repoName: string, branch = ""): string {
  const safeBranch = branch
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return safeBranch ? `${repoName}-${safeBranch}` : repoName;
}
