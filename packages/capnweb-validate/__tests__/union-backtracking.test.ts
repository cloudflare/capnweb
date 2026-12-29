// A union tries its branches in turn. When branches share a recursive property
// that is checked before the property that tells them apart, each level of
// nesting re-validates the whole subtree once per branch, so a few hundred
// bytes of argument cost exponential time before the method runs.
import { describe, it, expect } from "vitest";
import { accepts, checkedMethod, loadValidator, transformFixture } from "./helpers.js";

function argValidator(body: string) {
  const code = transformFixture(body, { target: "new Api()" }).code;
  return checkedMethod(loadValidator(code), "put").args![0]!;
}

const TREE = `type Node =
  | { id: string; children?: Node[]; kind: "dir" }
  | { id: string; children?: Node[]; kind: "file"; size: number };
class Api extends RpcTarget {
  async put(root: Node): Promise<void> {}
}`;

function nested(depth: number, kind: string, onRead?: () => void): unknown {
  let node: unknown;
  for (let i = 0; i <= depth; i++) {
    node = {
      get id() {
        onRead?.();
        return "a";
      },
      ...(node ? { children: [node] } : {}),
      kind,
    };
  }
  return node;
}

describe("union validation cost", () => {
  it("rejects a deep mismatching tree without exponential backtracking", () => {
    const validator = argValidator(TREE);
    let reads = 0;
    const root = nested(10, "neither", () => reads++);
    expect(accepts(validator, root)).toBe(false);
    // Only the root is looked at: once per branch.
    expect(reads).toBe(2);
  });

  it("still accepts and rejects the same values", () => {
    const validator = argValidator(TREE);
    expect(accepts(validator, nested(5, "dir"))).toBe(true);
    expect(accepts(validator, { id: "a", kind: "file", size: 1 })).toBe(true);
    expect(accepts(validator, { id: "a", kind: "file" })).toBe(false);
    expect(accepts(validator, { id: "a", kind: "dir", children: [{ id: 1, kind: "dir" }] })).toBe(false);
  });
});
