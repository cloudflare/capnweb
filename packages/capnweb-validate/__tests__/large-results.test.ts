// Validating a large result must not build an error for every union branch that doesn't match, and
// must not walk the result looking for stubs when its type can't hold any. See #320.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  v,
  validateReturn,
  wrapClientStub,
  type ServiceValidator,
} from "../src/internal/core.js";

const optionalString = v.union([v.undefined_, v.string]);

describe("union probing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds an error only when no branch matches", () => {
    // The type can hold a stub, so this covers the search for stubs as well as validation.
    const author = v.union([v.undefined_, v.stubOf({ serviceName: "User", methods: {} })]);
    const note = v.object({ text: optionalString, author });
    const validator = v.object({ note: v.union([v.undefined_, note]) });
    const capture = vi.spyOn(Error, "captureStackTrace");

    validateReturn({ note: { text: "hi" } }, validator, ["result"], "client");
    expect(capture).not.toHaveBeenCalled();

    expect(() => validateReturn({ note: { text: 1 } }, validator, ["result"], "client")).toThrow(
      "capnweb-validate: at result.note: expected union, got object"
    );
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("still reports real errors after a getter throws during a probe", () => {
    const boom = new Error("boom");
    const validator = v.union([v.object({ text: v.string }), v.undefined_]);
    const value = {
      get text(): string {
        throw boom;
      },
    };

    expect(() => validator(value, [])).toThrow(boom);
    expect(() => v.string(1, ["name"])).toThrow(
      "capnweb-validate: at name: expected string, got number"
    );
  });
});

describe("stub wrapping", () => {
  const userStub = v.stubOf({
    serviceName: "User",
    methods: { getName: { returns: v.string } },
  });
  const user = (name: unknown) => ({ dup() {}, getName: () => name });

  it("doesn't read a result whose type can't hold a stub", () => {
    const node = v.lazy(() => nodeShape);
    const nodeShape = v.object({ name: v.string, children: v.union([v.undefined_, v.array(node)]) });
    const read = vi.fn();
    const result = {
      get name(): string {
        read();
        return "root";
      },
    };

    expect(validateReturn(result, node, ["result"], "server")).toBe(result);
    expect(read).not.toHaveBeenCalled();
  });

  it("wraps stubs reached through mutually recursive types", () => {
    // `parent` comes before `owner`, so the search for stubs in `file` goes through `folder` and
    // back to `file` before it finds one. `folder` must still be known to hold stubs.
    const file = v.object({
      parent: v.union([v.undefined_, v.lazy(() => folder)]),
      owner: userStub,
    });
    const folder = v.object({ files: v.array(v.lazy(() => file)) });
    const drive: ServiceValidator = {
      serviceName: "Drive",
      methods: { getFile: { returns: file } },
    };
    const stub = wrapClientStub(
      { getFile: () => ({ parent: { files: [{ owner: user(123) }] }, owner: user("ada") }) },
      drive
    ) as any;

    const result = stub.getFile();
    expect(result.owner.getName()).toBe("ada");
    expect(() => result.parent.files[0].owner.getName()).toThrow(TypeError);
  });

  it.each([
    ["Map key", v.map(userStub, v.string), new Map([[user(123), "x"]]), (r: any) => [...r.keys()][0]],
    ["Map value", v.map(v.string, userStub), new Map([["x", user(123)]]), (r: any) => r.get("x")],
    ["Set", v.set(userStub), new Set([user(123)]), (r: any) => [...r][0]],
    ["tuple element", v.tuple([userStub]), [user(123)], (r: any) => r[0]],
    ["tuple rest", v.tuple([v.string], { rest: userStub }), ["x", user(123)], (r: any) => r[1]],
  ])("wraps a stub held in a %s", (_name, type, value, pick) => {
    const result = validateReturn(value, type, ["result"], "client");
    expect(() => pick(result).getName()).toThrow(TypeError);
  });
});
