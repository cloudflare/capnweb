// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the MIT license found in the LICENSE.txt file or at:
//     https://opensource.org/license/mit

// Core runtime helpers called by transformed user code. No capnweb dependency, so this also works with native Workers RPC.

import {
  isValidationTypeError,
  newValidationTypeError,
  type PropertyPath,
} from "../error.js";

const MAX_VALIDATION_DEPTH = 64;

type RuntimeShape =
  | { kind: "array"; element: Validator }
  | { kind: "map"; key: Validator; value: Validator }
  | { kind: "set"; element: Validator }
  | { kind: "tuple"; elements: Validator[]; rest?: Validator }
  | { kind: "object"; properties: Record<string, Validator>; index?: Validator }
  | { kind: "union"; branches: Validator[] }
  | { kind: "lazy"; thunk: () => Validator }
  | { kind: "stub"; service?: ServiceValidator };

const VALIDATOR_SHAPE = Symbol("capnweb-validate.validatorShape");

type InternalValidator = ((
  value: unknown,
  path: PropertyPath,
  probe?: boolean
) => boolean | void) & { [VALIDATOR_SHAPE]?: RuntimeShape };

export type Validator = ((
  value: unknown,
  path: PropertyPath
) => void) & { [VALIDATOR_SHAPE]?: RuntimeShape };

export type MethodSpec =
  | { unchecked: true }
  | {
      args?: Validator[];
      rest?: Validator;
      returns: Validator;
      unchecked?: false;
      /** Getter accessor: validated on read, not call. `args` empty, `returns` validates the read value. */
      isGetter?: boolean;
    };

export type ValidationMode = "throw" | "warn";

export type ServiceValidator = {
  serviceName: string;
  targetKind?: "workerEntrypoint";
  /** How a failed check is reported. "throw" (default) raises; "warn" logs and lets the value through. */
  mode?: ValidationMode;
  methods: Record<string, MethodSpec>;
  /** Platform-inherited methods (e.g. WorkerEntrypoint `fetch`) allowed through unvalidated; any other unknown method is refused. */
  passthrough?: string[];
};

type WrapSide = "server" | "client";

interface StubBase<T = unknown> extends Disposable {
  dup(): this;
  onRpcBroken(callback: (error: unknown) => void): void;
  readonly __RPC_STUB_BRAND: T;
}

type Stubable =
  | { readonly __RPC_TARGET_BRAND: never }
  | { readonly __WORKER_ENTRYPOINT_BRAND: never }
  | { readonly __DURABLE_OBJECT_BRAND: never }
  | ((...args: never[]) => unknown);

type BaseType =
  | void
  | undefined
  | null
  | boolean
  | number
  | bigint
  | string
  | Date
  | Set<unknown>
  | Error
  | RegExp
  | Blob
  | ArrayBuffer
  | DataView
  | Uint8Array
  | Uint8ClampedArray
  | Uint16Array
  | Uint32Array
  | Int8Array
  | Int16Array
  | Int32Array
  | BigUint64Array
  | BigInt64Array
  | Float32Array
  | Float64Array
  | ReadableStream<Uint8Array>
  | WritableStream<unknown>
  | URL
  | Request
  | Response
  | Headers;

// Arm ordering matters (mirrors the main package's `Stubify`):
// - `Promise` before `StubBase`: promise-backed stubs match both and must resolve through the
//   Promise arm.
// - `StubBase` before `Stubable`: a stub of a callable `T` is itself callable, so it matches
//   `Stubable`; checking `StubBase` first avoids double-wrapping existing stubs.
type Stubify<T> = T extends Promise<infer U>
  ? Stubify<U>
  : T extends StubBase<unknown>
    ? T
    : T extends Stubable
      ? ValidatedStub<T>
    : T extends Map<infer K, infer V>
      ? Map<Stubify<K>, Stubify<V>>
      : T extends Set<infer V>
        ? Set<Stubify<V>>
        : T extends []
          ? []
          : T extends [infer Head, ...infer Tail]
            ? [Stubify<Head>, ...Stubify<Tail>]
            : T extends readonly []
              ? readonly []
              : T extends readonly [infer Head, ...infer Tail]
                ? readonly [Stubify<Head>, ...Stubify<Tail>]
                : T extends Array<infer V>
                  ? Array<Stubify<V>>
                  : T extends ReadonlyArray<infer V>
                    ? ReadonlyArray<Stubify<V>>
                    : T extends BaseType
                      ? T
                      : T extends object
                        ? {
                            [K in keyof T as K extends string | number ? K : never]: Stubify<
                              T[K]
                            >;
                          }
                        : T;

declare const __RPC_MAP_VALUE_BRAND: unique symbol;
interface MapValuePlaceholder<T> {
  [__RPC_MAP_VALUE_BRAND]: T;
}
type NonStubMembers<T> = Exclude<T, StubBase<any>>;
type UnstubifyInner<T> =
  T extends StubBase<infer V> ? (T extends V ? UnstubifyInner<V> : (T | UnstubifyInner<V>))
  : T extends Promise<infer U> ? UnstubifyInner<U>
  : T extends Map<infer K, infer V> ? Map<Unstubify<K>, Unstubify<V>>
  : T extends Set<infer V> ? Set<Unstubify<V>>
  : T extends [] ? []
  : T extends [infer Head, ...infer Tail] ? [Unstubify<Head>, ...UnstubifyInner<Tail>]
  : T extends readonly [] ? readonly []
  : T extends readonly [infer Head, ...infer Tail] ? readonly [Unstubify<Head>, ...UnstubifyInner<Tail>]
  : T extends Array<infer V> ? Array<Unstubify<V>>
  : T extends ReadonlyArray<infer V> ? ReadonlyArray<Unstubify<V>>
  : T extends BaseType ? T
  : T extends { [key: string | number]: unknown } ? { [K in keyof T as K extends string | number ? K : never]: Unstubify<T[K]> }
  : T;
type Unstubify<T> =
  | NonStubMembers<T>
  | UnstubifyInner<T>
  | Promise<UnstubifyInner<T>>
  | MapValuePlaceholder<UnstubifyInner<T>>;
type UnstubifyAll<T extends readonly unknown[]> = {
  [K in keyof T]: Unstubify<T[K]>;
};
type IsAny<T> = 0 extends 1 & T ? true : false;
type StubResultInner<T> = Promise<Stubify<T>> & ValidatedStub<T> & StubBase<T>;
// Mirrors the main package's `Result` stub elision: a declared stub return/property collapses
// to the same type as returning the payload directly — but only for `Stubable` payloads, since
// only those await back to a stub. Distributes over unions, like the main package's `Result`,
// so e.g. `ValidatedStub<T> | null` elides (this also makes `never` stay `never` instead of
// matching the promise arm with `U = unknown`).
// `any` needs explicit guards: `[any] extends [X]` is true for any `X`, so without them a
// `Promise<any>` or `ValidatedStub<any>` return would recurse through the eliding arms and
// collapse to `Promise<unknown> & StubBase<unknown>` instead of keeping the full stub surface.
type StubResult<T> =
  IsAny<T> extends true ? StubResultInner<T>
  : T extends PromiseLike<unknown> & StubBase<infer U> ? StubResult<U>
  : T extends StubBase<infer U>
    ? (IsAny<U> extends true ? StubResultInner<T>
       : [U] extends [Stubable] ? StubResult<U> : StubResultInner<T>)
  : StubResultInner<T>;
type StubMethodOrProperty<T> = T extends (...args: infer P) => infer R
  ? (...args: UnstubifyAll<P>) => StubResult<Awaited<R>>
  : StubResult<Awaited<T>>;
// Deliberately repeats `StubMethodOrProperty`'s function arm instead of delegating to it:
// the extra conditional layer of a delegation tips `ValidatedStub`'s recursive instantiation
// over TypeScript's depth limit (TS2589).
type MaybeCallableStub<T> = T extends (...args: infer P) => infer R
  ? (...args: UnstubifyAll<P>) => StubResult<Awaited<R>>
  : unknown;
type InvalidNativePromiseInMapResult<T, Seen = never> =
  T extends unknown ? InvalidNativePromiseInMapResultImpl<T, Seen> : never;
type InvalidNativePromiseInMapResultImpl<T, Seen> =
  [T] extends [Seen] ? never
  : T extends StubBase<any> ? never
  : T extends PromiseLike<unknown> ? T
  : T extends Map<infer K, infer V>
    ? InvalidNativePromiseInMapResult<K, Seen | T> |
        InvalidNativePromiseInMapResult<V, Seen | T>
  : T extends Set<infer V> ? InvalidNativePromiseInMapResult<V, Seen | T>
  : T extends readonly [] ? never
  : T extends readonly [infer Head, ...infer Tail]
    ? InvalidNativePromiseInMapResult<Head, Seen | T> |
        InvalidNativePromiseInMapResult<Tail[number], Seen | T>
  : T extends ReadonlyArray<infer V> ? InvalidNativePromiseInMapResult<V, Seen | T>
  : T extends { [key: string | number]: unknown }
    ? InvalidNativePromiseInMapResult<
        T[Extract<keyof T, string | number>],
        Seen | T
      >
  : never;
type MapCallbackValue<T> =
  T extends unknown
    ? Omit<StubResult<T>, keyof Promise<unknown>> &
        MaybeCallableStub<T> &
        MapValuePlaceholder<T>
    : never;
type MapCallbackReturn<V> =
  InvalidNativePromiseInMapResult<V> extends never ? V : never;
// `-?`: reading a stub member never yields `undefined` (mirrors `Provider`).
export type ValidatedStub<T> = MaybeCallableStub<T> &
  (T extends object
    ? Pick<
        { [K in keyof T]-?: StubMethodOrProperty<T[K]> },
        Exclude<
          keyof T,
          | symbol
          | "__RPC_TARGET_BRAND"
          | "__WORKER_ENTRYPOINT_BRAND"
          | "__DURABLE_OBJECT_BRAND"
          | keyof StubBase<never>
        >
      > & {
        map<V>(callback: (value: MapCallbackValue<NonNullable<T>>) => MapCallbackReturn<V>): StubResult<
          Array<V>
        >;
      } &
        StubBase<T>
    : StubBase<T>);

const PROBE_MISMATCH = Symbol("capnweb-validate.probeMismatch");
let unionProbeDepth = 0;

function fail(
  path: PropertyPath,
  expected: string,
  value: unknown,
  probe?: boolean
): false {
  if (probe) return false;
  if (unionProbeDepth > 0) throw PROBE_MISMATCH;
  let actual = describe(value);
  throw newValidationTypeError(
    `capnweb-validate: at ${formatPath(
      path
    )}: expected ${expected}, got ${actual}`
  );
}

function probeBranch(
  branch: Validator,
  value: unknown,
  path: PropertyPath
): boolean {
  unionProbeDepth++;
  try {
    return (branch as InternalValidator)(value, path, true) !== false;
  } catch (err) {
    if (err === PROBE_MISMATCH || isValidationTypeError(err)) return false;
    throw err;
  } finally {
    unionProbeDepth--;
  }
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function formatPath(path: PropertyPath): string {
  if (path.length === 0) return "<root>";
  return path
    .map((p) => (typeof p === "number" ? `[${p}]` : `.${p}`))
    .join("")
    .replace(/^\./, "");
}

function withShape(validator: InternalValidator, shape: RuntimeShape): Validator {
  Object.defineProperty(validator, VALIDATOR_SHAPE, { value: shape });
  return validator as Validator;
}

function leaf(validator: InternalValidator): Validator {
  return validator as Validator;
}

function shapeOf(validator: Validator): RuntimeShape | undefined {
  return validator[VALIDATOR_SHAPE];
}

function validateStubBrand(
  value: unknown,
  path: PropertyPath,
  probe?: boolean
): boolean | void {
  let valueType = typeof value;
  if (
    value === null ||
    (valueType !== "object" && valueType !== "function") ||
    typeof (value as Record<string, unknown>).dup !== "function"
  ) {
    return fail(path, "stub", value, probe);
  }
}

/** Validator primitives. The transform emits references like `v.string`, `v.array(v.string)` when building service validators. */
export const v = {
  string: leaf((value, path, probe) => {
    if (typeof value !== "string") return fail(path, "string", value, probe);
  }),
  number: leaf((value, path, probe) => {
    if (typeof value !== "number") return fail(path, "number", value, probe);
  }),
  boolean: leaf((value, path, probe) => {
    if (typeof value !== "boolean") return fail(path, "boolean", value, probe);
  }),
  bigint: leaf((value, path, probe) => {
    if (typeof value !== "bigint") return fail(path, "bigint", value, probe);
  }),
  null_: leaf((value, path, probe) => {
    if (value !== null) return fail(path, "null", value, probe);
  }),
  undefined_: leaf((value, path, probe) => {
    if (value !== undefined) return fail(path, "undefined", value, probe);
  }),
  any(_value: unknown, _path: PropertyPath): void {
    // any / unknown / void, permissive on purpose.
  },
  array(elem: Validator): Validator {
    return withShape(
      (value, path, probe) => {
        if (!Array.isArray(value)) return fail(path, "array", value, probe);
        if (path.length >= MAX_VALIDATION_DEPTH)
          return fail(path, `a value nested at most ${MAX_VALIDATION_DEPTH} levels deep`, value, probe);
        for (let i = 0; i < value.length; i++) {
          if ((elem as InternalValidator)(value[i], [...path, i], probe) === false)
            return false;
        }
      },
      { kind: "array", element: elem }
    );
  },
  map(keyValidator: Validator, valueValidator: Validator): Validator {
    return withShape(
      (value, path, probe) => {
        if (!(value instanceof Map)) return fail(path, "Map", value, probe);
        if (path.length >= MAX_VALIDATION_DEPTH)
          return fail(path, `a value nested at most ${MAX_VALIDATION_DEPTH} levels deep`, value, probe);
        let i = 0;
        for (let [key, entryValue] of value) {
          if ((keyValidator as InternalValidator)(key, [...path, i, "key"], probe) === false)
            return false;
          if ((valueValidator as InternalValidator)(entryValue, [...path, i, "value"], probe) === false)
            return false;
          i++;
        }
      },
      { kind: "map", key: keyValidator, value: valueValidator }
    );
  },
  set(elem: Validator): Validator {
    return withShape(
      (value, path, probe) => {
        if (!(value instanceof Set)) return fail(path, "Set", value, probe);
        if (path.length >= MAX_VALIDATION_DEPTH)
          return fail(path, `a value nested at most ${MAX_VALIDATION_DEPTH} levels deep`, value, probe);
        let i = 0;
        for (let elemValue of value) {
          if ((elem as InternalValidator)(elemValue, [...path, i], probe) === false)
            return false;
          i++;
        }
      },
      { kind: "set", element: elem }
    );
  },
  tuple(
    elements: Validator[],
    opts?: { minLength?: number; rest?: Validator }
  ): Validator {
    let minLength = opts?.minLength ?? elements.length;
    let rest = opts?.rest;
    let label = `tuple(${elements.length})`;
    if (rest) label = `tuple(>=${minLength})`;
    else if (minLength !== elements.length)
      label = `tuple(${minLength}..${elements.length})`;
    return withShape(
      (value, path, probe) => {
        if (!Array.isArray(value)) return fail(path, "tuple", value, probe);
        if (
          value.length < minLength ||
          (!rest && value.length > elements.length)
        )
          return fail(path, label, value, probe);
        if (path.length >= MAX_VALIDATION_DEPTH)
          return fail(path, `a value nested at most ${MAX_VALIDATION_DEPTH} levels deep`, value, probe);
        for (let i = 0; i < value.length; i++) {
          let elem = i < elements.length ? elements[i]! : rest;
          if (elem && (elem as InternalValidator)(value[i], [...path, i], probe) === false)
            return false;
        }
      },
      rest ? { kind: "tuple", elements, rest } : { kind: "tuple", elements }
    );
  },
  object(
    shape: Record<string, Validator>,
    name?: string,
    index?: Validator
  ): Validator {
    let label = name ?? "object";
    let keys = Object.keys(shape);
    let fixed = new Set(keys);
    return withShape(
      (value, path, probe) => {
        if (
          value === null ||
          typeof value !== "object" ||
          Object.getPrototypeOf(value) !== Object.prototype
        ) {
          return fail(path, label, value, probe);
        }
        if (path.length >= MAX_VALIDATION_DEPTH)
          return fail(path, `a value nested at most ${MAX_VALIDATION_DEPTH} levels deep`, value, probe);
        let rec = value as Record<string, unknown>;
        for (let key of keys) {
          if ((shape[key]! as InternalValidator)(rec[key], [...path, key], probe) === false)
            return false;
        }
        if (index) {
          for (let key of Object.keys(rec)) {
            if (
              !fixed.has(key) &&
              (index as InternalValidator)(rec[key], [...path, key], probe) === false
            )
              return false;
          }
        }
      },
      { kind: "object", properties: shape, ...(index ? { index } : {}) }
    );
  },
  union(branches: Validator[], name?: string): Validator {
    let label = name ?? "union";
    return withShape(
      (value, path, probe) => {
        for (let branch of branches) {
          if (probeBranch(branch, value, path)) return;
        }
        return fail(path, label, value, probe);
      },
      { kind: "union", branches }
    );
  },
  literal(
    expected: string | number | boolean | null,
    label?: string
  ): Validator {
    let display = label ?? JSON.stringify(expected);
    return leaf((value, path, probe) => {
      if (value !== expected) return fail(path, display, value, probe);
    });
  },
  lazy(thunk: () => Validator): Validator {
    let inner: Validator | undefined;
    let resolve = (): Validator => (inner ??= thunk());
    return withShape(
      (value, path, probe) => {
        return (resolve() as InternalValidator)(value, path, probe);
      },
      { kind: "lazy", thunk: resolve }
    );
  },
  // ---- Built-in pass-by-value brands. Constructors are looked up lazily so a
  // runtime missing one (e.g. Node without `Blob`) doesn't crash on import.
  // These host objects use exact prototypes, so subclass instances (e.g. File
  // as Blob) are rejected.
  date: exactBrand("Date"),
  blob: exactBrand("Blob"),
  readableStream: exactBrand("ReadableStream"),
  writableStream: exactBrand("WritableStream"),
  url: exactBrand("URL"),
  headers: exactBrand("Headers"),
  request: exactBrand("Request"),
  response: exactBrand("Response"),
  // bytes and error are instanceof: capnweb accepts Buffer (a Uint8Array
  // subclass) for bytes, and matches any Error subclass for error.
  arrayBuffer: instanceBrand("ArrayBuffer"),
  dataView: arrayBufferViewBrand("DataView"),
  regexp: instanceBrand("RegExp"),
  typedArray(name: string): Validator {
    return arrayBufferViewBrand(name);
  },
  bytes: leaf((value, path, probe) => {
    if (!(value instanceof Uint8Array)) {
      return fail(path, "Uint8Array", value, probe);
    }
    return rejectSharedArrayBufferBacking(value, path, "Uint8Array", probe);
  }),
  error: leaf((value, path, probe) => {
    if (!(value instanceof Error)) return fail(path, "Error", value, probe);
  }),
  func: leaf((value, path, probe) => {
    if (typeof value !== "function") return fail(path, "function", value, probe);
  }),
  stub: withShape(
    function stub(value: unknown, path: PropertyPath, probe?: boolean): boolean | void {
      return validateStubBrand(value, path, probe);
    },
    { kind: "stub" }
  ),
  stubOf(service: ServiceValidator): Validator {
    return withShape(
      function stubOf(value: unknown, path: PropertyPath, probe?: boolean): boolean | void {
        return validateStubBrand(value, path, probe);
      },
      { kind: "stub", service }
    );
  },
};

function exactBrand(name: string): Validator {
  return leaf((value, path, probe) => {
    let ctor = (globalThis as Record<string, unknown>)[name] as
      | { prototype: unknown }
      | undefined;
    if (
      (typeof value !== "object" && typeof value !== "function") ||
      value === null ||
      typeof ctor !== "function" ||
      Object.getPrototypeOf(value) !== ctor.prototype
    ) {
      return fail(path, name, value, probe);
    }
  });
}

function instanceBrand(name: string): Validator {
  return leaf((value, path, probe) => {
    let ctor = (globalThis as Record<string, unknown>)[name];
    if (typeof ctor !== "function" || !(value instanceof ctor)) {
      return fail(path, name, value, probe);
    }
  });
}

function arrayBufferViewBrand(name: string): Validator {
  return leaf((value, path, probe) => {
    let ctor = (globalThis as Record<string, unknown>)[name];
    if (typeof ctor !== "function" || !(value instanceof ctor)) {
      return fail(path, name, value, probe);
    }
    return rejectSharedArrayBufferBacking(
      value as { buffer?: unknown },
      path,
      name,
      probe
    );
  });
}

function rejectSharedArrayBufferBacking(
  value: { buffer?: unknown },
  path: PropertyPath,
  name: string,
  probe?: boolean
): boolean | void {
  let ctor = (globalThis as Record<string, unknown>).SharedArrayBuffer;
  if (typeof ctor === "function" && value.buffer instanceof ctor) {
    return fail(path, `${name} backed by ArrayBuffer`, value, probe);
  }
}

// ---------------------------------------------------------------------------
// Server-side wrapping.
//
// The transform rewrites server boundary call sites to pass a generated
// `__validator`; the helper wraps the target in a Proxy that validates each
// method's incoming args and return value before delegating.
// ---------------------------------------------------------------------------

function isUncheckedMethod(
  methodSpec: MethodSpec
): methodSpec is { unchecked: true } {
  return methodSpec.unchecked === true;
}

export function validateArgs(
  args: unknown[],
  methodSpec: Exclude<MethodSpec, { unchecked: true }>,
  serviceName: string,
  prop: string
): void {
  let specArgs = methodSpec.args ?? [];
  for (let i = 0; i < specArgs.length; i++) {
    specArgs[i]!(args[i], [serviceName, prop, i]);
  }
  if (methodSpec.rest) {
    for (let i = specArgs.length; i < args.length; i++) {
      methodSpec.rest(args[i], [serviceName, prop, i]);
    }
  }
  // Extra args beyond the declared parameter list are ignored, not refused: a
  // newer caller passing a parameter that this build's signature doesn't know
  // about is normal schema evolution. wrapArgs drops them before the call.
}

const SERVER_PASSTHROUGH_METHODS = new Set([
  "constructor",
  "toString",
  "toLocaleString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
]);

const STUB_PASSTHROUGH_METHODS = new Set([
  ...SERVER_PASSTHROUGH_METHODS,
  "dup",
  "onRpcBroken",
  "map",
  // Promise machinery a client stub manufactures as callables.
  "then",
  "catch",
  "finally",
]);

// A method absent from the surface passes through only if it is infrastructure
// or a platform hook; anything else is refused.
function canPassThrough(
  prop: string,
  validator: ServiceValidator,
  side: WrapSide
): boolean {
  let infrastructure =
    side === "server" ? SERVER_PASSTHROUGH_METHODS : STUB_PASSTHROUGH_METHODS;
  return (
    infrastructure.has(prop) || validator.passthrough?.includes(prop) === true
  );
}

// Own-property lookup: a plain map inherits `toString`/`valueOf`/etc. from
// Object.prototype, which would read back as a bogus spec.
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

// Descriptor of `prop` own or inherited below Object.prototype, or undefined
// when absent (so probing a missing prop stays a no-op rather than a refusal).
function exposedDescriptor(
  obj: object,
  prop: string
): PropertyDescriptor | undefined {
  for (let o: object | null = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    let d = Object.getOwnPropertyDescriptor(o, prop);
    if (d) return d;
  }
  return undefined;
}


function missingMethod(serviceName: string, prop: string): never {
  throw newValidationTypeError(
    `capnweb-validate: refused ${serviceName}.${prop}: it is not declared on ` +
      `${serviceName}'s RPC interface. To expose it, declare it on the ` +
      `interface type and rebuild so the validator regenerates. Note that ` +
      `instance properties cannot be accessed over RPC; define a method or ` +
      `getter instead.`
  );
}

function reportValidationFailure(err: unknown): void {
  // Warn mode logs the mismatch and lets the value through. Re-throw non-validation errors: those are real bugs.
  if (isValidationTypeError(err)) {
    console.warn(err.message);
    return;
  }
  throw err;
}

function checkArgs(
  mode: ValidationMode,
  args: unknown[],
  methodSpec: Exclude<MethodSpec, { unchecked: true }>,
  serviceName: string,
  prop: string
): void {
  if (mode === "throw") {
    validateArgs(args, methodSpec, serviceName, prop);
    return;
  }
  try {
    validateArgs(args, methodSpec, serviceName, prop);
  } catch (err) {
    reportValidationFailure(err);
  }
}

function wrapArgs(
  args: unknown[],
  methodSpec: Exclude<MethodSpec, { unchecked: true }>,
  serviceName: string,
  prop: string
): unknown[] {
  let specArgs = methodSpec.args ?? [];
  let next: unknown[] | undefined;
  let wrapOne = (i: number, validator: Validator): void => {
    let wrapped = wrapResolvedValue(
      args[i],
      validator,
      [serviceName, prop, i],
      "client",
      // Preserve native stubs so user code can forward them over workerd RPC
      // without leaking a non-cloneable validation Proxy.
      false
    );
    if (wrapped !== args[i]) {
      next ??= args.slice();
      next[i] = wrapped;
    }
  };
  for (let i = 0; i < specArgs.length; i++) wrapOne(i, specArgs[i]!);
  if (methodSpec.rest) {
    for (let i = specArgs.length; i < args.length; i++) {
      wrapOne(i, methodSpec.rest);
    }
    return next ?? args;
  }
  // Undeclared trailing args are validated by nothing, so drop them rather
  // than hand them to the implementation: `greet(name, ...rest)` or
  // `arguments` would otherwise see values no validator ever looked at. Only
  // safe when the spec declares its params; a client-side spec omits `args`.
  if (methodSpec.args && args.length > specArgs.length) {
    return (next ?? args).slice(0, specArgs.length);
  }
  return next ?? args;
}

export function wrapServerTarget<T extends object>(
  target: T,
  validator: ServiceValidator
): T {
  return new Proxy(target, {
    get(t, prop) {
      if (typeof prop !== "string") {
        // Symbol-keyed members (Symbol.dispose etc.): forward bound to `t`.
        let orig = Reflect.get(t, prop, t);
        return typeof orig === "function" ? orig.bind(t) : orig;
      }
      let methodSpec = own(validator.methods, prop);
      if (!methodSpec) {
        // Infra / platform hook: forward the real member (read or bound).
        if (canPassThrough(prop, validator, "server")) {
          let orig = Reflect.get(t, prop, t);
          return typeof orig === "function" ? orig.bind(t) : orig;
        }
        // Outside the surface: refuse a real member without invoking it (a
        // getter would otherwise run and leak); an absent prop reads undefined.
        let desc = exposedDescriptor(t, prop);
        if (!desc) return undefined;
        return typeof desc.value === "function"
          ? (..._args: unknown[]): never =>
              missingMethod(validator.serviceName, prop)
          : missingMethod(validator.serviceName, prop);
      }
      // `t` as receiver so a declared getter can read private state.
      let orig = Reflect.get(t, prop, t);
      if (isWrappedMethod(orig)) {
        // Already wrapped in place by @validateRpc() on the class; don't
        // validate twice.
        return (orig as (...a: unknown[]) => unknown).bind(t);
      }
      if (!isUncheckedMethod(methodSpec) && methodSpec.isGetter) {
        return validateReturn(
          orig,
          methodSpec.returns,
          [validator.serviceName, prop],
          "server",
          validator.mode ?? "throw"
        );
      }
      if (typeof orig !== "function") return orig;
      let mode = validator.mode ?? "throw";
      return function wrapped(this: unknown, ...args: unknown[]): unknown {
        if (isUncheckedMethod(methodSpec)) {
          return Reflect.apply(orig as (...a: unknown[]) => unknown, t, args);
        }
        checkArgs(mode, args, methodSpec, validator.serviceName, prop);
        let wrappedArgs = wrapArgs(args, methodSpec, validator.serviceName, prop);
        let result = Reflect.apply(
          orig as (...a: unknown[]) => unknown,
          t,
          wrappedArgs
        );
        return validateReturn(
          result,
          methodSpec.returns,
          [validator.serviceName, prop, "<return>"],
          "server",
          mode
        );
      };
    },
  });
}

export function validateReturn(
  result: unknown,
  returns: Validator,
  path: PropertyPath,
  side: WrapSide,
  mode: ValidationMode = "throw"
): unknown {
  if (isRpcPromiseLike(result)) {
    return wrapRpcPromise(result, returns, path, side, mode);
  }
  let resultType = typeof result;
  if (
    result !== null &&
    (resultType === "object" || resultType === "function") &&
    typeof (result as { then?: unknown }).then === "function"
  ) {
    return (result as Promise<unknown>).then((value) =>
      validateResolvedValue(value, returns, path, side, mode)
    );
  }
  return validateResolvedValue(result, returns, path, side, mode);
}

function validateResolvedValue(
  value: unknown,
  validator: Validator,
  path: PropertyPath,
  side: WrapSide,
  mode: ValidationMode
): unknown {
  // Only the receiver validates. Returns are received by the client, so it
  // checks them; the server is the sender and only wraps nested capabilities.
  if (side === "client") {
    if (mode === "warn") {
      try {
        validator(value, path);
      } catch (err) {
        // Validation failed: warn and pass the original value through unwrapped.
        reportValidationFailure(err);
        return value;
      }
    } else {
      validator(value, path);
    }
  }
  return wrapResolvedValue(value, validator, path, side);
}

const mayHoldStubsCache = new WeakMap<Validator, boolean>();

// Reachability of any wrappable stub (`v.stubOf(service)`) in a validator graph.
// Uses Tarjan's SCC so mutually recursive `v.lazy` cycles cannot cache `false`
// for a node whose cycle reaches a stub through another member.
function mayHoldStubs(root: Validator): boolean {
  let cached = mayHoldStubsCache.get(root);
  if (cached !== undefined) return cached;

  let nextIndex = 0;
  let indices = new Map<Validator, number>();
  let lowlinks = new Map<Validator, number>();
  let onStack = new Set<Validator>();
  let stack: Validator[] = [];

  function visit(validator: Validator): boolean {
    let known = mayHoldStubsCache.get(validator);
    if (known !== undefined) return known;

    let shape = shapeOf(validator);
    if (!shape) {
      mayHoldStubsCache.set(validator, false);
      return false;
    }
    if (shape.kind === "stub") {
      let holds = shape.service !== undefined;
      mayHoldStubsCache.set(validator, holds);
      return holds;
    }

    let idx = nextIndex++;
    indices.set(validator, idx);
    lowlinks.set(validator, idx);
    stack.push(validator);
    onStack.add(validator);

    let hasStub = false;
    let checkChild = (child: Validator): void => {
      let childKnown = mayHoldStubsCache.get(child);
      if (childKnown !== undefined) {
        if (childKnown) hasStub = true;
        return;
      }
      let childIdx = indices.get(child);
      if (childIdx === undefined) {
        if (visit(child)) hasStub = true;
        let childLow = lowlinks.get(child);
        if (childLow !== undefined && childLow < lowlinks.get(validator)!) {
          lowlinks.set(validator, childLow);
        }
      } else if (onStack.has(child)) {
        if (childIdx < lowlinks.get(validator)!) {
          lowlinks.set(validator, childIdx);
        }
      }
    };

    switch (shape.kind) {
      case "array":
      case "set":
        checkChild(shape.element);
        break;
      case "map":
        checkChild(shape.key);
        checkChild(shape.value);
        break;
      case "tuple":
        for (let elem of shape.elements) checkChild(elem);
        if (shape.rest) checkChild(shape.rest);
        break;
      case "object":
        for (let prop of Object.values(shape.properties)) checkChild(prop);
        if (shape.index) checkChild(shape.index);
        break;
      case "union":
        for (let branch of shape.branches) checkChild(branch);
        break;
      case "lazy":
        checkChild(shape.thunk());
        break;
      default: {
        let _exhaustive: never = shape;
        return Boolean(_exhaustive);
      }
    }

    if (lowlinks.get(validator) === idx) {
      while (true) {
        let node = stack.pop()!;
        onStack.delete(node);
        mayHoldStubsCache.set(node, hasStub);
        if (node === validator) break;
      }
    }
    return hasStub;
  }

  return visit(root);
}

function wrapResolvedValue(
  value: unknown,
  validator: Validator,
  path: PropertyPath,
  side: WrapSide,
  wrapStubs = true
): unknown {
  if (!wrapStubs || path.length >= MAX_VALIDATION_DEPTH) return value;
  if (!mayHoldStubs(validator)) return value;
  let shape = shapeOf(validator);
  if (!shape) return value;
  if (shape.kind === "lazy")
    return wrapResolvedValue(value, shape.thunk(), path, side, wrapStubs);
  if (shape.kind === "union") {
    let last = shape.branches.length - 1;
    for (let i = 0; i <= last; i++) {
      let branch = shape.branches[i]!;
      // On the client side, `value` already passed the union validator, so if
      // every earlier branch failed, the last branch is guaranteed to match
      // without re-validating its subtree.
      if ((i === last && side === "client") || probeBranch(branch, value, path)) {
        return wrapResolvedValue(value, branch, path, side, wrapStubs);
      }
    }
    return value;
  }
  if (shape.kind === "stub") {
    if (!shape.service) return value;
    let valueType = typeof value;
    if (value === null || (valueType !== "object" && valueType !== "function"))
      return value;
    if (
      side === "server" &&
      typeof Reflect.get(value as object, "dup") === "function"
    ) {
      // A value with `dup()` is already a stub, not a local `RpcTarget`. Its target
      // validates its own calls, and wrapping a workerd stub in a `Proxy` breaks
      // native RPC serialization and `ctx.restore()` persistence.
      return value;
    }
    return side === "server"
      ? wrapServerTarget(value as object, shape.service)
      : wrapClientStub(value as object, shape.service);
  }
  if (shape.kind === "array" || shape.kind === "tuple") {
    if (!Array.isArray(value)) return value;
    let next: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      let elemValidator =
        shape.kind === "array"
          ? shape.element
          : (shape.elements[i] ?? shape.rest);
      if (!elemValidator || !mayHoldStubs(elemValidator)) continue;
      let wrapped = wrapResolvedValue(
        value[i],
        elemValidator,
        [...path, i],
        side,
        wrapStubs
      );
      if (wrapped !== value[i]) {
        next ??= value.slice();
        copyDisposeDescriptor(value, next);
        next[i] = wrapped;
      }
    }
    return next ?? value;
  }
  if (shape.kind === "map") {
    if (!(value instanceof Map)) return value;
    let wrapKey = mayHoldStubs(shape.key);
    let wrapValue = mayHoldStubs(shape.value);
    let entries = [...value.entries()];
    let next: Map<unknown, unknown> | undefined;
    for (let i = 0; i < entries.length; i++) {
      let [key, entryValue] = entries[i]!;
      let wrappedKey = wrapKey
        ? wrapResolvedValue(key, shape.key, [...path, i, "key"], side, wrapStubs)
        : key;
      let wrappedValue = wrapValue
        ? wrapResolvedValue(
            entryValue,
            shape.value,
            [...path, i, "value"],
            side,
            wrapStubs
          )
        : entryValue;
      if (wrappedKey !== key || wrappedValue !== entryValue) {
        next ??= new Map(entries.slice(0, i));
        copyDisposeDescriptor(value, next);
      }
      if (next) next.set(wrappedKey, wrappedValue);
    }
    return next ?? value;
  }
  if (shape.kind === "set") {
    if (!(value instanceof Set)) return value;
    let values = [...value.values()];
    let next: Set<unknown> | undefined;
    for (let i = 0; i < values.length; i++) {
      let elemValue = values[i]!;
      let wrapped = wrapResolvedValue(
        elemValue,
        shape.element,
        [...path, i],
        side,
        wrapStubs
      );
      if (wrapped !== elemValue) {
        next ??= new Set(values.slice(0, i));
        copyDisposeDescriptor(value, next);
      }
      if (next) next.add(wrapped);
    }
    return next ?? value;
  }
  if (shape.kind === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return value;
    let rec = value as Record<string, unknown>;
    let next: Record<string, unknown> | undefined;
    for (let [key, propValidator] of Object.entries(shape.properties)) {
      if (!mayHoldStubs(propValidator)) continue;
      let wrapped = wrapResolvedValue(
        rec[key],
        propValidator,
        [...path, key],
        side,
        wrapStubs
      );
      if (wrapped !== rec[key]) {
        next ??= { ...rec };
        copyDisposeDescriptor(value, next);
        next[key] = wrapped;
      }
    }
    // Index-signature / Record values: wrap each dynamic key not covered by a
    // fixed property, so stubs reached through `Record<string, Stub<T>>` are
    // wrapped and their pipelined calls validate.
    if (shape.index && mayHoldStubs(shape.index)) {
      for (let key of Object.keys(rec)) {
        if (own(shape.properties, key) !== undefined) continue;
        let wrapped = wrapResolvedValue(
          rec[key],
          shape.index,
          [...path, key],
          side,
          wrapStubs
        );
        if (wrapped !== rec[key]) {
          next ??= { ...rec };
          copyDisposeDescriptor(value, next);
          next[key] = wrapped;
        }
      }
    }
    return next ?? value;
  }
  return value;
}

function copyDisposeDescriptor(source: object, target: object): void {
  if (typeof Symbol.dispose !== "symbol") return;
  let descriptor = Object.getOwnPropertyDescriptor(source, Symbol.dispose);
  if (
    descriptor &&
    !Object.prototype.hasOwnProperty.call(target, Symbol.dispose)
  ) {
    Object.defineProperty(target, Symbol.dispose, descriptor);
  }
}

function isRpcPromiseLike(
  value: unknown
): value is (...args: unknown[]) => unknown {
  return (
    typeof value === "function" &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function wrapRpcPromise(
  result: (...args: unknown[]) => unknown,
  returns: Validator,
  path: PropertyPath,
  side: WrapSide,
  mode: ValidationMode
): object {
  return new Proxy(result, {
    get(target, prop, receiver) {
      if (prop === "then") {
        return (
          onfulfilled?: ((value: unknown) => unknown) | null,
          onrejected?: ((reason: unknown) => unknown) | null
        ) => {
          return callValidatedThen(
            target,
            receiver,
            returns,
            path,
            side,
            mode,
            onfulfilled,
            onrejected
          );
        };
      }
      if (prop === "catch") {
        return (onrejected?: ((reason: unknown) => unknown) | null) => {
          return callValidatedThen(
            target,
            receiver,
            returns,
            path,
            side,
            mode,
            undefined,
            onrejected
          );
        };
      }
      if (prop === "finally") {
        return (onfinally?: (() => unknown) | null) => {
          return callValidatedThen(
            target,
            receiver,
            returns,
            path,
            side,
            mode,
            (value) => {
              return Promise.resolve(onfinally?.()).then(() => value);
            },
            (reason) => {
              return Promise.resolve(onfinally?.()).then(() => {
                throw reason;
              });
            }
          );
        };
      }
      if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
      let methodSpec = methodSpecFor(returns, prop);
      if (methodSpec) {
        if (!isUncheckedMethod(methodSpec) && methodSpec.isGetter) {
          let result = Reflect.get(target, prop, receiver);
          return validateReturn(
            result,
            methodSpec.returns,
            [...path, prop],
            side,
            mode
          );
        }
        return function wrappedPipelined(
          this: unknown,
          ...args: unknown[]
        ): unknown {
          let orig = Reflect.get(target, prop, receiver);
          if (isUncheckedMethod(methodSpec)) {
            return Reflect.apply(
              orig as (...a: unknown[]) => unknown,
              target,
              args
            );
          }
          // Only the receiving side checks args; a client's pipelined call is outgoing.
          if (side === "server") {
            checkArgs(
              mode,
              args,
              methodSpec,
              serviceNameFor(returns) ?? "Service",
              prop
            );
          }
          let wrappedArgs =
            side === "server"
              ? wrapArgs(
                  args,
                  methodSpec,
                  serviceNameFor(returns) ?? "Service",
                  prop
                )
              : args;
          let result = Reflect.apply(
            orig as (...a: unknown[]) => unknown,
            target,
            wrappedArgs
          );
          return validateReturn(
            result,
            methodSpec.returns,
            [...path, prop, "<return>"],
            side,
            mode
          );
        };
      }
      let propValidator = propertyValidatorFor(returns, prop);
      if (propValidator) {
        let nextPath = numericKey(prop)
          ? [...path, Number(prop)]
          : [...path, prop];
        let next = Reflect.get(target, prop, receiver);
        if (isRpcPromiseLike(next))
          return wrapRpcPromise(next, propValidator, nextPath, side, mode);
        return validateResolvedValue(next, propValidator, nextPath, side, mode);
      }
      if (prop === "dup") {
        let orig = Reflect.get(target, prop, receiver);
        if (typeof orig === "function") {
          return (...args: unknown[]): unknown => {
            let duplicate = (orig as (...a: unknown[]) => unknown).apply(
              target,
              args
            );
            // Keep the duplicate validated; pass non-promise results through.
            return isRpcPromiseLike(duplicate)
              ? wrapRpcPromise(duplicate, returns, path, side, mode)
              : duplicate;
          };
        }
      }
      if (STUB_PASSTHROUGH_METHODS.has(prop))
        return Reflect.get(target, prop, receiver);
      // A service-less stub (e.g. recursive) has no method list to check, so pass the call through instead of throwing.
      if (isUnknownSurfaceStub(returns))
        return Reflect.get(target, prop, receiver);
      return missingMethod(serviceNameFor(returns) ?? formatPath(path), prop);
    },
    apply(target, thisArg, argArray) {
      return Reflect.apply(
        target as (...args: unknown[]) => unknown,
        thisArg,
        argArray
      );
    },
  });
}

function callValidatedThen(
  target: (...args: unknown[]) => unknown,
  receiver: unknown,
  returns: Validator,
  path: PropertyPath,
  side: WrapSide,
  mode: ValidationMode,
  onfulfilled?: ((value: unknown) => unknown) | null,
  onrejected?: ((reason: unknown) => unknown) | null
): Promise<unknown> {
  let then = Reflect.get(target, "then", receiver) as (
    onfulfilled?: ((value: unknown) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null
  ) => Promise<unknown>;
  return Reflect.apply(then, target, [
    (value: unknown) => {
      // Validation runs in the fulfillment handler; route a failure to onrejected so the awaiter rejects rather than hangs,
      // or rethrow when there is no onrejected (bare `.then(onF)`) to reject the chained promise.
      let wrapped: unknown;
      try {
        wrapped = validateResolvedValue(value, returns, path, side, mode);
      } catch (err) {
        if (onrejected) return onrejected(err);
        throw err;
      }
      return onfulfilled ? onfulfilled(wrapped) : wrapped;
    },
    onrejected,
  ]);
}

function methodSpecFor(
  validator: Validator,
  prop: string
): MethodSpec | undefined {
  let shape = shapeOf(validator);
  if (shape?.kind === "lazy") return methodSpecFor(shape.thunk(), prop);
  if (shape?.kind !== "stub") return undefined;
  return shape.service ? own(shape.service.methods, prop) : undefined;
}

function serviceNameFor(validator: Validator): string | undefined {
  let shape = shapeOf(validator);
  if (shape?.kind === "lazy") return serviceNameFor(shape.thunk());
  if (shape?.kind !== "stub") return undefined;
  return shape.service?.serviceName;
}

// True for a stub whose service surface could not be resolved. Pipelined
// access on it can't be checked, so the runtime passes it through.
function isUnknownSurfaceStub(validator: Validator): boolean {
  let shape = shapeOf(validator);
  while (shape?.kind === "lazy") shape = shapeOf(shape.thunk());
  return shape?.kind === "stub" && !shape.service;
}

function propertyValidatorFor(
  validator: Validator,
  prop: string
): Validator | undefined {
  let shape = shapeOf(validator);
  if (shape?.kind === "lazy") return propertyValidatorFor(shape.thunk(), prop);
  if (shape?.kind === "object")
    return own(shape.properties, prop) ?? shape.index;
  if (shape?.kind === "array" && numericKey(prop)) return shape.element;
  if (shape?.kind === "tuple" && numericKey(prop)) {
    let i = Number(prop);
    return i < shape.elements.length ? shape.elements[i] : shape.rest;
  }
  return undefined;
}

function numericKey(prop: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(prop);
}

export function splitTrailingValidator(rest: unknown[]): {
  args: unknown[];
  validator: ServiceValidator;
} {
  let validator = rest.at(-1);
  if (!isServiceValidator(validator)) {
    throw new Error("capnweb-validate: internal helper missing validator");
  }
  return { args: rest.slice(0, -1), validator };
}

function isServiceValidator(value: unknown): value is ServiceValidator {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { serviceName?: unknown }).serviceName === "string" &&
    typeof (value as { methods?: unknown }).methods === "object"
  );
}

// ---------------------------------------------------------------------------
// Client-side wrapping.
//
// The helper wraps a client stub in a Proxy that validates resolved returns
// before user code; outgoing args are validated by the receiving side.
// ---------------------------------------------------------------------------

export function wrapClientStub(
  stub: object,
  validator: ServiceValidator
): object {
  return new Proxy(stub, {
    get(t, prop, receiver) {
      let orig = Reflect.get(t, prop, receiver);
      if (typeof prop !== "string") {
        // See wrapServerTarget: forward symbol-keyed members bound to the
        // target so disposal and other well-known-symbol hooks keep working.
        return typeof orig === "function" ? orig.bind(t) : orig;
      }
      let methodSpec = own(validator.methods, prop);
      if (methodSpec && !isUncheckedMethod(methodSpec) && methodSpec.isGetter) {
        return validateReturn(
          orig,
          methodSpec.returns,
          [validator.serviceName, prop],
          "client",
          validator.mode ?? "throw"
        );
      }
      if (typeof orig !== "function") return orig;
      if (!methodSpec) {
        if (prop === "dup") {
          return (...args: unknown[]): unknown =>
            wrapClientStub(
              (orig as (...a: unknown[]) => unknown).apply(t, args) as object,
              validator
            );
        }
        if (canPassThrough(prop, validator, "client"))
          return (orig as (...a: unknown[]) => unknown).bind(t);
        return (..._args: unknown[]): never =>
          missingMethod(validator.serviceName, prop);
      }
      let mode = validator.mode ?? "throw";
      return function wrapped(this: unknown, ...args: unknown[]): unknown {
        let result = Reflect.apply(
          orig as (...a: unknown[]) => unknown,
          t,
          args
        );
        if (isUncheckedMethod(methodSpec)) return result;
        return validateReturn(
          result,
          methodSpec.returns,
          [validator.serviceName, prop, "<return>"],
          "client",
          mode
        );
      };
    },
  });
}

export function __validateStub<T>(
  stub: object,
  validator: ServiceValidator
): ValidatedStub<T> {
  return wrapClientStub(stub, validator) as ValidatedStub<T>;
}

export function __validateRpcClass<T extends new (...args: any[]) => object>(
  validator: ServiceValidator
): (value: T, context?: unknown) => T {
  return function validateRpcClass(value: T, _context?: unknown): T {
    // Wrap the declared methods in place on the class's prototype instead of
    // returning a Proxy from the constructor: workerd's native RPC serializes
    // branded RpcTargets, not Proxies; `#` fields, `instanceof`, and identity
    // keep working; and decorated-extends-decorated composes through ordinary
    // prototype inheritance (subclass-only methods wrapped by the subclass
    // validator, inherited methods by the base's). Undeclared members are
    // left untouched; the RPC layers refuse instance properties themselves.
    wrapPrototypeMethods(
      (value as unknown as { prototype: object }).prototype,
      validator
    );
    return value;
  };
}

/**
 * Marks prototype methods that `__validateRpcClass` has already wrapped, so
 * decorating a subclass of a decorated base (or decorating twice) never
 * double-validates, and session wrappers can pass such methods through.
 * `Symbol.for` so duplicate bundled copies of this package recognize each
 * other's wrappers; not a security boundary (symbols never cross the wire).
 */
const WRAPPED_METHOD = Symbol.for("capnweb-validate.wrappedMethod");

export function isWrappedMethod(fn: unknown): boolean {
  return (
    typeof fn === "function" &&
    (fn as unknown as Record<PropertyKey, unknown>)[WRAPPED_METHOD] === true
  );
}

function markWrapped<F extends (...args: never[]) => unknown>(
  fn: F,
  like: (...args: never[]) => unknown
): F {
  Object.defineProperty(fn, WRAPPED_METHOD, { value: true });
  Object.defineProperty(fn, "name", { value: like.name, configurable: true });
  Object.defineProperty(fn, "length", {
    value: like.length,
    configurable: true,
  });
  return fn;
}

function wrapPrototypeMethods(
  proto: object,
  validator: ServiceValidator
): void {
  let mode = validator.mode ?? "throw";
  for (let prop of Object.keys(validator.methods)) {
    let methodSpec = validator.methods[prop]!;
    // Unchecked members (overloads, platform hooks) stay raw by design.
    if (isUncheckedMethod(methodSpec)) continue;
    // Find the implementation wherever it lives on the chain. If it's
    // inherited from an undecorated base we shadow it with a wrapper on this
    // prototype; if it's inherited from a decorated base it's already
    // wrapped and the base's validator governs it.
    let desc = exposedDescriptor(proto, prop);
    // Declared but implemented as an instance member (or absent): there's
    // nothing on the prototype to wrap, and the RPC layers refuse instance
    // properties themselves.
    if (!desc) continue;
    if (methodSpec.isGetter) {
      let origGet = desc.get;
      if (typeof origGet !== "function" || isWrappedMethod(origGet)) continue;
      let spec = methodSpec;
      let wrappedGet = markWrapped(function (this: unknown): unknown {
        return validateReturn(
          origGet.call(this),
          spec.returns,
          [validator.serviceName, prop],
          "server",
          mode
        );
      }, origGet);
      Object.defineProperty(proto, prop, {
        get: wrappedGet,
        set: desc.set,
        enumerable: desc.enumerable ?? false,
        configurable: true,
      });
      continue;
    }
    let orig = desc.value;
    if (typeof orig !== "function" || isWrappedMethod(orig)) continue;
    let spec = methodSpec;
    let origFn = orig as (...a: unknown[]) => unknown;
    let wrapped = markWrapped(function (
      this: unknown,
      ...args: unknown[]
    ): unknown {
      checkArgs(mode, args, spec, validator.serviceName, prop);
      let wrappedArgs = wrapArgs(args, spec, validator.serviceName, prop);
      let result = Reflect.apply(origFn, this, wrappedArgs);
      return validateReturn(
        result,
        spec.returns,
        [validator.serviceName, prop, "<return>"],
        "server",
        mode
      );
    },
    origFn);
    Object.defineProperty(proto, prop, {
      value: wrapped,
      writable: desc.writable ?? true,
      enumerable: desc.enumerable ?? false,
      configurable: true,
    });
  }
}
