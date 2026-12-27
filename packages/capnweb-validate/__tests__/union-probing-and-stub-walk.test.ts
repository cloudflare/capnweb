// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the MIT license found in the LICENSE.txt file or at:
//     https://opensource.org/license/mit

// Regression tests for cloudflare/capnweb#320:
// 1. Speculative union branch probing avoids allocating Error/stack traces on
//    mismatched branches while preserving byte-for-byte error parity.
// 2. wrapResolvedValue skips stub-free validator shapes in O(1) via Tarjan SCC
//    reachability (`mayHoldStubs`) while still wrapping stubs in all container,
//    union, self-recursive lazy, and mutually recursive lazy shapes.

import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { newValidationTypeError } from "../src/error.js";
import {
  v,
  validateReturn,
  wrapServerTarget,
  type ServiceValidator,
  type Validator,
} from "../src/internal/core.js";

const opt = (inner: Validator): Validator => v.union([v.undefined_, inner]);

const childService: ServiceValidator = {
  serviceName: "Child",
  methods: {
    getName: { args: [], returns: v.string },
    echo: { args: [v.string], returns: v.string },
  },
};

const childStub = v.stubOf(childService);

function fakeStub(
  methods: Record<string, (...args: unknown[]) => unknown>
): Record<string, unknown> {
  const s: Record<string, unknown> = { ...methods };
  s.dup = () => fakeStub(methods);
  return s;
}

function captureError(fn: () => void): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("Expected function to throw");
}

describe("union probing error parity and edge cases", () => {
  it("preserves exact TypeError messages for failing unions at root and nested paths", () => {
    const unnamed = v.union([v.undefined_, v.string]);
    const errRoot = captureError(() => unnamed(42, []));
    expect(errRoot).toBeInstanceOf(TypeError);
    expect((errRoot as TypeError).message).toBe(
      "capnweb-validate: at <root>: expected union, got number"
    );

    const named = v.union([v.string, v.boolean], "StrOrBool");
    const errNested = captureError(() => named(null, ["user", "flags", 2]));
    expect(errNested).toBeInstanceOf(TypeError);
    expect((errNested as TypeError).message).toBe(
      "capnweb-validate: at user.flags[2]: expected StrOrBool, got null"
    );

    const errArray = captureError(() => unnamed([1, 2], ["items"]));
    expect((errArray as TypeError).message).toBe(
      "capnweb-validate: at items: expected union, got array"
    );
  });

  it("preserves exact error messages for nested unions and containers inside unions", () => {
    const inner = v.union([v.string, v.number], "Inner");
    const outer = v.union([inner, v.boolean], "Outer");

    expect(() => outer("ok", [])).not.toThrow();
    expect(() => outer(123, [])).not.toThrow();
    expect(() => outer(true, [])).not.toThrow();

    const errOuter = captureError(() => outer({}, ["cfg", "val"]));
    expect(errOuter).toBeInstanceOf(TypeError);
    expect((errOuter as TypeError).message).toBe(
      "capnweb-validate: at cfg.val: expected Outer, got object"
    );

    const containerUnion = v.object({
      obj: opt(v.object({ x: v.number })),
      arr: opt(v.array(v.string)),
      tup: opt(v.tuple([v.string, v.number])),
      map: opt(v.map(v.string, v.number)),
      set: opt(v.set(v.boolean)),
    });

    expect(() =>
      containerUnion(
        {
          obj: { x: 1 },
          arr: ["a"],
          tup: ["a", 1],
          map: new Map([["k", 1]]),
          set: new Set([true]),
        },
        []
      )
    ).not.toThrow();

    expect((captureError(() => containerUnion({ obj: { x: "bad" } }, [])) as Error).message).toBe(
      "capnweb-validate: at obj: expected union, got object"
    );
    expect((captureError(() => containerUnion({ arr: [1] }, [])) as Error).message).toBe(
      "capnweb-validate: at arr: expected union, got array"
    );
    expect((captureError(() => containerUnion({ tup: ["a", "b"] }, [])) as Error).message).toBe(
      "capnweb-validate: at tup: expected union, got array"
    );
    expect(
      (captureError(() => containerUnion({ map: new Map([["k", "bad"]]) }, [])) as Error).message
    ).toBe("capnweb-validate: at map: expected union, got object");
    expect(
      (captureError(() => containerUnion({ set: new Set(["bad"]) }, [])) as Error).message
    ).toBe("capnweb-validate: at set: expected union, got object");
  });

  it("handles depth-limit errors cleanly inside and outside unions", () => {
    let deepValidator: Validator = v.number;
    let deepValue: unknown = 1;
    for (let i = 0; i < 70; i++) {
      deepValidator = v.array(deepValidator);
      deepValue = [deepValue];
    }

    const directErr = captureError(() => deepValidator(deepValue, []));
    expect(directErr).toBeInstanceOf(TypeError);
    expect((directErr as TypeError).message).toContain(
      "expected a value nested at most 64 levels deep, got array"
    );

    const unionWithDeep = v.union([v.undefined_, deepValidator], "MaybeDeep");
    const unionErr = captureError(() => unionWithDeep(deepValue, ["payload"]));
    expect(unionErr).toBeInstanceOf(TypeError);
    expect((unionErr as TypeError).message).toBe(
      "capnweb-validate: at payload: expected MaybeDeep, got array"
    );
  });

  it("rethrows non-validation errors unchanged and restores probing state", () => {
    const boom = new Error("user getter exploded");
    const plainTypeError = new TypeError("unrelated plain TypeError");

    const throwingBranch: Validator = () => {
      throw boom;
    };
    const plainTypeErrorBranch: Validator = () => {
      throw plainTypeError;
    };

    const u1 = v.union([throwingBranch, v.string]);
    expect(() => u1("x", [])).toThrow(boom);

    const u2 = v.union([plainTypeErrorBranch, v.string]);
    expect(() => u2("x", [])).toThrow(plainTypeError);

    // Probing depth must be restored to 0 so subsequent failures throw real ValidationTypeErrors.
    const afterErr = captureError(() => v.string(99, ["after"]));
    expect(afterErr).toBeInstanceOf(TypeError);
    expect((afterErr as TypeError).message).toBe(
      "capnweb-validate: at after: expected string, got number"
    );
  });

  it("supports custom validators inside unions that call built-ins or throw newValidationTypeError", () => {
    // Custom validator calls v.object() via its 2-arg signature and relies on it
    // throwing on mismatch before accessing `value.a.length`.
    const nonEmptyObj: Validator = (value, path) => {
      v.object({ a: v.string })(value, path);
      if ((value as { a: string }).a.length === 0) {
        throw newValidationTypeError("capnweb-validate: empty");
      }
    };

    const u = v.union([nonEmptyObj, v.number], "ObjOrNum");
    expect(() => u({ a: "hi" }, [])).not.toThrow();
    expect(() => u(42, [])).not.toThrow();
    // `null` fails v.object inside nonEmptyObj without crashing on `(null).a.length`.
    const nullErr = captureError(() => u(null, ["x"]));
    expect((nullErr as TypeError).message).toBe(
      "capnweb-validate: at x: expected ObjOrNum, got null"
    );
    // `{ a: "" }` throws newValidationTypeError directly, treated as mismatch.
    const emptyErr = captureError(() => u({ a: "" }, ["x"]));
    expect((emptyErr as TypeError).message).toBe(
      "capnweb-validate: at x: expected ObjOrNum, got object"
    );
  });
});

describe("mayHoldStubs and wrapResolvedValue", () => {
  it("skips walking stub-free shapes (including nested containers, bare v.stub, and lazy cycles)", () => {
    // On side === "server", validation does not run, so only wrapResolvedValue
    // would touch data properties (validateReturn itself only checks `.then` for thenables).
    const readProps: PropertyKey[] = [];
    const tracked = new Proxy(
      { a: "x", b: [1, 2], c: new Map([["k", "v"]]), d: new Set(["s"]) },
      {
        get(target, prop, receiver) {
          if (prop !== "then") readProps.push(prop);
          return Reflect.get(target, prop, receiver);
        },
      }
    );

    const stubFreeObject = v.object(
      {
        a: opt(v.string),
        b: opt(v.array(v.number)),
        c: opt(v.map(v.string, v.string)),
        d: opt(v.set(v.string)),
        e: opt(v.tuple([v.boolean], { rest: v.bigint })),
        f: opt(v.func),
        g: opt(v.any),
        h: opt(v.date),
        i: opt(v.stub), // bare v.stub without service has nothing to wrap
      },
      "StubFree",
      v.string
    );

    expect(validateReturn(tracked, stubFreeObject, [], "server")).toBe(tracked);
    expect(readProps).toEqual([]);

    // Self-recursive stub-free lazy cycle
    let selfLazy: Validator;
    selfLazy = v.object({
      name: v.string,
      next: opt(v.lazy(() => selfLazy)),
    });
    expect(validateReturn(tracked, selfLazy, [], "server")).toBe(tracked);
    expect(readProps).toEqual([]);

    // Mutually recursive stub-free lazy cycle A -> B -> A
    let nodeA: Validator;
    let nodeB: Validator;
    nodeA = v.object({ b: opt(v.lazy(() => nodeB)) });
    nodeB = v.object({ a: opt(v.lazy(() => nodeA)) });
    expect(validateReturn(tracked, nodeA, [], "server")).toBe(tracked);
    expect(validateReturn(tracked, nodeB, [], "server")).toBe(tracked);
    expect(readProps).toEqual([]);
  });

  it("wraps v.stubOf across every container shape on client and server sides", () => {
    const badClientStub = () => fakeStub({ getName: () => 999, echo: (x) => x });
    const localServerTarget = () => ({ getName: () => "ok", echo: (x: unknown) => x });

    // Direct stubOf
    const directClient = validateReturn(badClientStub(), childStub, [], "client") as {
      getName(): unknown;
    };
    expect(() => directClient.getName()).toThrow(TypeError);

    const rawLocal = localServerTarget();
    const directServer = validateReturn(rawLocal, childStub, [], "server") as {
      echo(x: unknown): unknown;
    };
    expect(directServer).not.toBe(rawLocal);
    expect(() => directServer.echo(123)).toThrow(TypeError);
    expect(directServer.echo("ok")).toBe("ok");

    // Existing stub (with dup()) passed out from server stays unwrapped
    const existingStub = badClientStub();
    expect(validateReturn(existingStub, childStub, [], "server")).toBe(existingStub);

    // Array
    const arrClient = validateReturn([badClientStub()], v.array(childStub), [], "client") as Array<{
      getName(): unknown;
    }>;
    expect(() => arrClient[0]!.getName()).toThrow(TypeError);

    // Tuple (fixed and rest)
    const tupValidator = v.tuple([v.string, childStub], { rest: childStub });
    const tupClient = validateReturn(
      ["tag", badClientStub(), badClientStub()],
      tupValidator,
      [],
      "client"
    ) as [string, { getName(): unknown }, { getName(): unknown }];
    expect(tupClient[0]).toBe("tag");
    expect(() => tupClient[1].getName()).toThrow(TypeError);
    expect(() => tupClient[2].getName()).toThrow(TypeError);

    // Map (stub value)
    const mapValClient = validateReturn(
      new Map([["k", badClientStub()]]),
      v.map(v.string, childStub),
      [],
      "client"
    ) as Map<string, { getName(): unknown }>;
    expect(() => mapValClient.get("k")!.getName()).toThrow(TypeError);

    // Map (stub key)
    const mapKeyClient = validateReturn(
      new Map([[badClientStub(), "v"]]),
      v.map(childStub, v.string),
      [],
      "client"
    ) as Map<{ getName(): unknown }, string>;
    const [wrappedKey] = [...mapKeyClient.keys()];
    expect(() => wrappedKey!.getName()).toThrow(TypeError);

    // Set
    const setClient = validateReturn(
      new Set([badClientStub()]),
      v.set(childStub),
      [],
      "client"
    ) as Set<{ getName(): unknown }>;
    const [wrappedElem] = [...setClient.values()];
    expect(() => wrappedElem!.getName()).toThrow(TypeError);

    // Object fixed property + index signature
    const objValidator = v.object({ fixed: childStub, plain: v.string }, "Bag", childStub);
    const objClient = validateReturn(
      { fixed: badClientStub(), plain: "hi", dyn: badClientStub() },
      objValidator,
      [],
      "client"
    ) as { fixed: { getName(): unknown }; plain: string; dyn: { getName(): unknown } };
    expect(objClient.plain).toBe("hi");
    expect(() => objClient.fixed.getName()).toThrow(TypeError);
    expect(() => objClient.dyn.getName()).toThrow(TypeError);

    // Union
    const unionValidator = opt(childStub);
    expect(validateReturn(undefined, unionValidator, [], "client")).toBeUndefined();
    const unionClient = validateReturn(badClientStub(), unionValidator, [], "client") as {
      getName(): unknown;
    };
    expect(() => unionClient.getName()).toThrow(TypeError);
  });

  it("wraps stubs inside self-recursive and mutually recursive v.lazy cycles (Tarjan SCC soundness)", () => {
    const badClientStub = () => fakeStub({ getName: () => 42, echo: (x) => x });

    // 1. Self-recursive lazy tree with optional stub
    let treeValidator: Validator;
    treeValidator = v.object({
      stub: opt(childStub),
      child: opt(v.lazy(() => treeValidator)),
    });
    const wrappedTree = validateReturn(
      { child: { child: { stub: badClientStub() } } },
      treeValidator,
      [],
      "client"
    ) as { child: { child: { stub: { getName(): unknown } } } };
    expect(() => wrappedTree.child.child.stub.getName()).toThrow(TypeError);

    // 2. Mutual recursion A -> B -> A where ONLY B directly holds a stub; start from A.
    let a1: Validator;
    let b1: Validator;
    a1 = v.object({ b: opt(v.lazy(() => b1)) });
    b1 = v.object({ a: opt(v.lazy(() => a1)), stub: opt(childStub) });

    const res1 = validateReturn({ b: { stub: badClientStub() } }, a1, [], "client") as {
      b: { stub: { getName(): unknown } };
    };
    expect(() => res1.b.stub.getName()).toThrow(TypeError);

    // 3. Critical Tarjan SCC ordering: A visits B *before* A visits its own stub field,
    // and B has NO stub field of its own (only back-edge to A).
    // Naive DFS+memo would wrongly cache `mayHoldStubs(B) = false` when starting from A.
    let a2: Validator;
    let b2: Validator;
    a2 = v.object({
      b: opt(v.lazy(() => b2)),
      stub: opt(childStub),
    });
    b2 = v.object({
      a: opt(v.lazy(() => a2)),
    });

    // Trigger SCC discovery starting at a2 first.
    const resA2 = validateReturn({ stub: badClientStub() }, a2, [], "client") as {
      stub: { getName(): unknown };
    };
    expect(() => resA2.stub.getName()).toThrow(TypeError);

    // Now enter directly at b2: it MUST know b2 -> a2 -> stub is reachable!
    const resB2 = validateReturn(
      { a: { stub: badClientStub() } },
      b2,
      [],
      "client"
    ) as { a: { stub: { getName(): unknown } } };
    expect(() => resB2.a.stub.getName()).toThrow(TypeError);
  });

  it("preserves union branch order and rethrows non-validation errors in wrapResolvedValue", () => {
    const boom = new Error("custom probe error");
    const explodingBranch: Validator = () => {
      throw boom;
    };
    const u = v.union([explodingBranch, childStub]);
    expect(() => validateReturn(fakeStub({}), u, [], "server")).toThrow(boom);

    // Subsequent validations still produce full TypeErrors.
    expect(() => v.number("bad", ["k"])).toThrow(
      "capnweb-validate: at k: expected number, got string"
    );
  });

  it("preserves native stubs passed as incoming server arguments (wrapStubs = false)", () => {
    let receivedStub: unknown;
    const svcValidator: ServiceValidator = {
      serviceName: "Host",
      methods: {
        take: { args: [childStub], returns: v.undefined_ },
      },
    };
    const stubArg = fakeStub({ getName: () => "ok", echo: (x) => x });
    const host = wrapServerTarget(
      {
        take(s: unknown) {
          receivedStub = s;
        },
      },
      svcValidator
    ) as { take(s: unknown): void };

    host.take(stubArg);
    expect(receivedStub).toBe(stubArg);
  });
});

describe("large stub-free nested optional tree performance regression (#320)", () => {
  it("validates a large nested optional tree quickly and returns the same reference", () => {
    const leaf = v.object({
      id: v.string,
      label: opt(v.string),
      score: opt(v.number),
      active: opt(v.boolean),
    });
    const group = v.object({
      id: v.string,
      title: opt(v.string),
      items: opt(v.array(leaf)),
    });
    const section = v.object({
      id: v.string,
      name: opt(v.string),
      groups: opt(v.array(group)),
    });
    const root = v.object({
      version: v.number,
      sections: opt(v.array(section)),
    });

    // 40 * 8 * 4 * 4 = 5,120 leaf items (~6,761 objects, ~25k optional unions)
    const payload = {
      version: 1,
      sections: Array.from({ length: 40 }, (_, s) => ({
        id: `s-${s}`,
        name: `Section ${s}`,
        groups: Array.from({ length: 8 }, (_, g) => ({
          id: `g-${s}-${g}`,
          title: `Group ${g}`,
          items: Array.from({ length: 16 }, (_, i) => ({
            id: `i-${s}-${g}-${i}`,
            label: `Item ${i}`,
            score: i,
            active: i % 2 === 0,
          })),
        })),
      })),
    };

    const start = performance.now();
    const out = validateReturn(payload, root, ["Api", "getTree", "<return>"], "client");
    const elapsedMs = performance.now() - start;

    expect(out).toBe(payload);
    // Before #320 this payload took multiple seconds; after #320 it finishes in ~5-20ms.
    expect(elapsedMs).toBeLessThan(1000);

    // Ensure a deep type error is still caught.
    (payload.sections[39]!.groups[7]!.items[15] as { score: unknown }).score = "wrong";
    expect(() =>
      validateReturn(payload, root, ["Api", "getTree", "<return>"], "client")
    ).toThrow(TypeError);
  });
});
