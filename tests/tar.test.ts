import { describe, expect, it } from "vitest";
import { makeTarHeader } from "../src/lib/tar";

function text(bytes: Uint8Array, offset: number, length: number): string {
  return new TextDecoder().decode(bytes.subarray(offset, offset + length)).replace(/\0.*$/, "");
}

describe("Docker tar writer", () => {
  it("writes a valid ustar header with checksum", () => {
    const header = makeTarHeader("layer/VERSION", 3);
    expect(header).toHaveLength(512);
    expect(text(header, 0, 100)).toBe("layer/VERSION");
    expect(Number.parseInt(text(header, 124, 12).trim(), 8)).toBe(3);
    expect(text(header, 257, 6)).toBe("ustar");
    expect(text(header, 156, 1)).toBe("0");

    const storedChecksum = Number.parseInt(text(header, 148, 8).trim(), 8);
    const mutable = header.slice();
    mutable.fill(0x20, 148, 156);
    const computed = mutable.reduce((sum, byte) => sum + byte, 0);
    expect(storedChecksum).toBe(computed);
  });
});
