import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  BundlePackWriter,
  buildGitBasicAuthorization,
  buildGitHubBasicAuthorization,
  buildGitBundleHeader,
  parsePackHeader
} from "../src/lib/git-bundle";

const head = "1111111111111111111111111111111111111111";
const tag = "2222222222222222222222222222222222222222";

describe("Git bundle format", () => {
  it("builds UTF-8 Git Basic auth for custom Git hosts", () => {
    const header = buildGitBasicAuthorization("portal-user", "密码123");
    expect(header.startsWith("Basic ")).toBe(true);
    expect(
      Buffer.from(header.slice("Basic ".length), "base64").toString("utf8")
    ).toBe("portal-user:密码123");
  });

  it("builds GitHub Basic auth without exposing a token in browser storage", () => {
    expect(buildGitHubBasicAuthorization()).toBeNull();
    const header = buildGitHubBasicAuthorization("ghp_example_token");
    expect(header?.startsWith("Basic ")).toBe(true);
    expect(
      Buffer.from(header!.slice("Basic ".length), "base64").toString("utf8")
    ).toBe("x-access-token:ghp_example_token");
    expect(() => buildGitHubBasicAuthorization("bad token")).toThrow(
      /Token 格式无效/
    );
  });

  it("builds a v2 bundle header for one branch, tags, and HEAD", () => {
    const header = new TextDecoder().decode(
      buildGitBundleHeader("main", head, [
        { ref: "refs/tags/v1.0", oid: tag },
        { ref: "refs/tags/v1.0^{}", oid: head }
      ])
    );
    expect(header).toBe(
      [
        "# v2 git bundle",
        `${head} refs/heads/main`,
        `${tag} refs/tags/v1.0`,
        `${head} HEAD`,
        "",
        ""
      ].join("\n")
    );
    expect(header).not.toContain("^{}");
  });

  it("parses supported PACK headers and rejects invalid packs", () => {
    const header = new Uint8Array(12);
    header.set(new TextEncoder().encode("PACK"), 0);
    const view = new DataView(header.buffer);
    view.setUint32(4, 2);
    view.setUint32(8, 42);
    expect(parsePackHeader(header)).toEqual({ version: 2, objectCount: 42 });

    const empty = header.slice();
    new DataView(empty.buffer).setUint32(8, 0);
    expect(() => parsePackHeader(empty)).toThrow(/不包含任何对象/);
  });

  it("streams Pack bytes while validating the incremental trailer SHA-1", async () => {
    const payload = new Uint8Array(4096);
    payload.set(new TextEncoder().encode("PACK"), 0);
    const view = new DataView(payload.buffer);
    view.setUint32(4, 2);
    view.setUint32(8, 1);
    for (let index = 12; index < payload.byteLength; index += 1) {
      payload[index] = index % 251;
    }
    const trailer = createHash("sha1").update(payload).digest();
    const pack = new Uint8Array(payload.byteLength + trailer.byteLength);
    pack.set(payload, 0);
    pack.set(trailer, payload.byteLength);

    const chunks: Uint8Array[] = [];
    const writable = {
      write: async (chunk: Uint8Array) => {
        chunks.push(new Uint8Array(chunk));
      }
    };
    const writer = new BundlePackWriter(writable as any, () => undefined);
    await writer.init();
    await writer.push(pack.subarray(0, 7));
    await writer.push(pack.subarray(7, 31));
    await writer.push(pack.subarray(31, 2000));
    await writer.push(pack.subarray(2000));
    const result = await writer.finish();

    expect(result.packBytes).toBe(pack.byteLength);
    expect(result.objectCount).toBe(1);
    expect(result.packSha).toBe(trailer.toString("hex"));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(pack));
  });

  it("rejects a Pack with a corrupted trailer", async () => {
    const pack = new Uint8Array(64);
    pack.set(new TextEncoder().encode("PACK"), 0);
    const view = new DataView(pack.buffer);
    view.setUint32(4, 2);
    view.setUint32(8, 1);
    const writer = new BundlePackWriter(
      { write: async () => undefined } as any,
      () => undefined
    );
    await writer.init();
    await writer.push(pack);
    await expect(writer.finish()).rejects.toThrow(/Trailer 校验失败/);
  });
});
