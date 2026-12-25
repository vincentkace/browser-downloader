export interface ParsedGitUrl {
  url: string;
  origin: string;
  host: string;
  repoName: string;
  safeId: string;
  segments: string[];
}

export interface ParseGitUrlOptions {
  allowInsecureHttp?: boolean;
  defaultOrigin?: string;
}

export function parseGitUrl(
  input: string,
  options: ParseGitUrlOptions = {}
): ParsedGitUrl {
  let value = input.trim();
  if (!value) {
    throw new Error(
      options.allowInsecureHttp
        ? "请填写 Git 仓库地址。"
        : "请填写 Git HTTPS 仓库地址。"
    );
  }

  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    value = `${options.defaultOrigin || "https://github.com"}/${value}.git`;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      options.allowInsecureHttp
        ? "输入错误：请填写完整的 Git 仓库地址。"
        : "输入错误：请填写完整的 HTTPS Git 仓库地址。"
    );
  }
  if (
    url.protocol !== "https:" &&
    !(options.allowInsecureHttp && url.protocol === "http:")
  ) {
    throw new Error("地址错误：只允许 HTTPS 仓库，避免凭据明文传输。");
  }
  if (url.username || url.password) {
    throw new Error("安全提示：不要把账号密码写进仓库 URL，请使用下方的凭据输入框。");
  }

  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "") + ".git";
  const segments = url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment, index, all) =>
      index === all.length - 1
        ? segment.replace(/\.git$/i, "")
        : segment
    );
  if (!url.hostname || segments.length !== 2) {
    throw new Error("地址错误：应类似 https://github.com/owner/repo.git。");
  }

  const repoName = segments.at(-1)!;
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
