// Copyright (c) 2025 Cloudflare, Inc.
// Licensed under the MIT license found in the LICENSE.txt file or at:
//     https://opensource.org/license/mit

/// <reference types="@cloudflare/workers-types" />
import { expect, it, describe } from "vitest";
import { RpcStub as NativeRpcStub, RpcTarget as NativeRpcTarget, env, DurableObject } from "cloudflare:workers";
import { newHttpBatchRpcSession, newWebSocketRpcSession, RpcStub, RpcPromise, RpcTarget } from "../src/index-workers.js";
import { v, wrapServerTarget, __validateRpcClass, type ServiceValidator } from "../packages/capnweb-validate/src/internal/core.js";
import { Counter, TestTarget } from "./test-util.js";

class JsCounter extends RpcTarget {
  constructor(private i: number = 0) {
    super();
  }

  increment(amount: number = 1): number {
    this.i += amount;
    return this.i;
  }

  get value() {
    return this.i;
  }
}

class NativeCounter extends RpcTarget {
  constructor(private i: number = 0) {
    super();
  }

  increment(amount: number = 1): number {
    this.i += amount;
    return this.i;
  }

  get value() {
    return this.i;
  }
}

class CounterFactory extends RpcTarget {
  getNative() {
    return new NativeRpcStub(new NativeCounter());
  }

  getBroken(): NativeRpcStub<NativeCounter> {
    throw new RangeError("test error");
  }

  getNativeEmbedded() {
    return {stub: new NativeRpcStub(new NativeCounter())};
  }

  get newCounter() {
    return new NativeRpcStub(new NativeCounter());
  }

  getJs() {
    return new RpcStub(new JsCounter());
  }

  getJsEmbedded() {
    return {stub: new RpcStub(new JsCounter())};
  }
}

async function pumpMicrotasks() {
  for (let i = 0; i < 16; i++) {
    await Promise.resolve();
  }
}

describe("workerd compatibility", () => {
  it("allows native RpcStubs to be created using userspace RpcTargets", async () => {
    let stub = new NativeRpcStub(new JsCounter());
    expect(await stub.increment()).toBe(1);
    expect(await stub.increment()).toBe(2);

    expect(await stub.value).toBe(2);
  })

  it("allows userspace RpcStubs to be created using native RpcTargets", async () => {
    let stub = new RpcStub(new NativeCounter());
    expect(await stub.increment()).toBe(1);
    expect(await stub.increment()).toBe(2);

    expect(await stub.value).toBe(2);
  })

  it("can wrap a native stub in a userspace stub", async () => {
    let stub = new RpcStub(new NativeRpcStub(new NativeCounter()));
    expect(await stub.increment()).toBe(1);
    expect(await stub.increment()).toBe(2);

    expect(await stub.value).toBe(2);
  })

  it("can return a native stub from a userspace call", async () => {
    // Returning a bare stub.
    {
      let factory = new RpcStub(new CounterFactory());
      let stub = await factory.getNative();
      expect(await stub.increment()).toBe(1);
      expect(await stub.increment()).toBe(2);

      expect(await stub.value).toBe(2);
    }

    // Again with a stub wrapped in an object.
    {
      let factory = new RpcStub(new CounterFactory());
      let obj = await factory.getNativeEmbedded();
      expect(await obj.stub.increment()).toBe(1);
      expect(await obj.stub.increment()).toBe(2);

      expect(await obj.stub.value).toBe(2);
    }
  })

  it("can wrap a native promise or property in a userspace stub", async () => {
    // Wrap a native RpcPromise in a userspace stub.
    {
      let factory = new NativeRpcStub(new CounterFactory());
      let stub = new RpcStub(factory.getNative());
      expect(await stub.increment()).toBe(1);
      expect(await stub.increment()).toBe(2);

      expect(await stub.value).toBe(2);
    }

    // Wrap a native RpcProperty in a userspace stub.
    {
      let factory = new NativeRpcStub(new CounterFactory());
      let stub = new RpcStub(factory.getNativeEmbedded().stub);
      expect(await stub.increment()).toBe(1);
      expect(await stub.increment()).toBe(2);

      expect(await stub.value).toBe(2);
    }
  })

  it("can wrap a native promise in a userspace promise", async () => {
    // Wrapping in RpcPromise (rather than RpcStub) exercises the rpc-thenable adoption path,
    // which pipelines calls on the native thenable without eagerly awaiting it.
    let factory = new NativeRpcStub(new CounterFactory());
    let stub = new RpcPromise(factory.getNative());
    expect(await stub.increment()).toBe(1);
    expect(await stub.increment()).toBe(2);

    expect(await stub.value).toBe(2);
  })

  it("can dup a userspace promise wrapping a native promise", async () => {
    let factory = new NativeRpcStub(new CounterFactory());
    let promise = new RpcPromise(factory.getNative());

    // dup() routes through get([]), which must produce an independent hook aliasing the same
    // underlying native promise.
    let dup = promise.dup();
    expect(await dup.increment()).toBe(1);
    expect(await promise.increment()).toBe(2);
  })

  it("can pass a wrapped native promise as an RPC argument", async () => {
    class CounterUser extends RpcTarget {
      useCounter(counter: RpcStub<NativeCounter>) {
        return counter.increment(5);
      }
    }

    let factory = new NativeRpcStub(new CounterFactory());
    let user = new RpcStub(new CounterUser());
    let arg = new RpcPromise(factory.getNative());
    expect(await user.useCounter(<any>arg)).toBe(5);
  })

  it("reports brokenness when a wrapped native promise rejects", async () => {
    let factory = new NativeRpcStub(new CounterFactory());
    let promise = new RpcPromise(<any>factory.getBroken());

    let errors: any[] = [];
    promise.onRpcBroken(err => { errors.push(err); });

    await expect(Promise.resolve(promise)).rejects.toThrow("test error");
    await pumpMicrotasks();
    expect(errors.length).toBe(1);
    expect(errors[0].message).toBe("test error");
  })

  it("can pipeline on a native stub returned from a userspace call", async () => {
    {
      let factory = new RpcStub(new CounterFactory());
      let obj = factory.getNative();
      expect(await obj.increment()).toBe(1);
      expect(await obj.increment()).toBe(2);

      expect(await obj.value).toBe(2);
    }

    {
      let factory = new RpcStub(new CounterFactory());
      let obj = factory.getNativeEmbedded();
      expect(await obj.stub.increment()).toBe(1);
      expect(await obj.stub.increment()).toBe(2);

      expect(await obj.stub.value).toBe(2);
    }
  })

  it("can wrap a userspace stub in a native stub", async () => {
    let stub = new NativeRpcStub(new RpcStub(new JsCounter()));
    expect(await stub.increment()).toBe(1);
    expect(await stub.increment()).toBe(2);

    expect(await stub.value).toBe(2);
  })

  it("can return a userspace stub from a native call", async () => {
    // Returning a bare stub.
    {
      let factory = new NativeRpcStub(new CounterFactory());
      let stub = await factory.getJs();
      expect(await stub.increment()).toBe(1);
      expect(await stub.increment()).toBe(2);

      expect(await stub.value).toBe(2);
    }

    // Again with a stub wrapped in an object.
    {
      let factory = new NativeRpcStub(new CounterFactory());
      let obj = await factory.getJsEmbedded();
      expect(await obj.stub.increment()).toBe(1);
      expect(await obj.stub.increment()).toBe(2);

      expect(await obj.stub.value).toBe(2);
    }
  })

  it("can wrap a userspace promise or property in a native stub", async () => {
    // Wrap a userspace RpcPromise in a native stub.
    {
      let factory = new RpcStub(new CounterFactory());
      let stub = new NativeRpcStub(factory.getJs());
      expect(await stub.increment()).toBe(1);
      expect(await stub.increment()).toBe(2);

      expect(await stub.value).toBe(2);
    }

    // Wrap a userspace property (which is actually also an RpcPromise) in a native stub.
    {
      let factory = new RpcStub(new CounterFactory());
      let stub = new NativeRpcStub(factory.getJsEmbedded().stub);
      expect(await stub.increment()).toBe(1);
      expect(await stub.increment()).toBe(2);

      expect(await stub.value).toBe(2);
    }
  })

  it("can pipeline on a userspace stub returned from a native call", async () => {
    {
      let factory = new NativeRpcStub(new CounterFactory());
      let obj = factory.getJs();
      expect(await obj.increment()).toBe(1);
      expect(await obj.increment()).toBe(2);

      expect(await obj.value).toBe(2);
    }

    {
      let factory = new NativeRpcStub(new CounterFactory());
      let obj = factory.getJsEmbedded();
      expect(await obj.stub.increment()).toBe(1);
      expect(await obj.stub.increment()).toBe(2);

      expect(await obj.stub.value).toBe(2);
    }
  })

  it("reads a returned native property only once", async () => {
    let factory = new NativeRpcStub(new CounterFactory());
    let counter = new RpcStub(() => factory.newCounter)();
    expect(await Promise.all([counter.increment(), counter.increment()])).toStrictEqual([1, 2]);
  })

  // In the next tests, `factory` wraps a native stub, so calls on it return native promises.

  it("reads a property of a pending native promise as an independent copy", async () => {
    let factory = new RpcStub(new NativeRpcStub(new CounterFactory()));
    let obj = factory.getNativeEmbedded();
    let [stub1, stub2] = await Promise.all([obj.stub, obj.stub]);
    stub1[Symbol.dispose]();
    expect(await stub2.increment()).toBe(1);
  })

  it("keeps calls on a pending native promise in order", async () => {
    let factory = new RpcStub(new NativeRpcStub(new CounterFactory()));

    // A call can't overtake an earlier map().
    {
      let counter = factory.getNative();
      expect(await Promise.all([counter.map(c => c.increment()), counter.increment()]))
          .toStrictEqual([1, 2]);
    }

    // A call can't overtake an earlier call whose argument settles before `counter` does.
    {
      let counter = factory.getNative();
      let amount = new RpcStub(new JsCounter()).increment(5);
      expect(await Promise.all([counter.increment(amount), counter.increment(1)]))
          .toStrictEqual([5, 6]);
    }
  })

  it("can call through a numeric key in the result of a pending native promise", async () => {
    let getRooms = new RpcStub(new NativeRpcStub(() => ({"42": new NativeCounter()})));
    expect(await getRooms()["42"].increment()).toBe(1);
  })

  it("reports the rejection of a native promise only through the pipelined call", async () => {
    let factory = new RpcStub(new NativeRpcStub(new CounterFactory()));
    let unhandled: unknown[] = [];
    let listener = (event: PromiseRejectionEvent) => { unhandled.push(event.reason); };
    addEventListener("unhandledrejection", listener);
    await expect(factory.getBroken().increment()).rejects.toThrow("test error");
    // Unhandled rejections are reported once the microtask queue drains.
    await new Promise(resolve => setTimeout(resolve, 0));
    removeEventListener("unhandledrejection", listener);
    expect(unhandled).toStrictEqual([]);
  })

  it("can wrap a ServiceStub in an RpcStub", async () => {
    let result = await new RpcStub((<any>env).testServer).greet("World");
    expect(result).toBe("Hello, World!");
  });

});

interface Env {
  testServer: Fetcher
}

interface TestDo extends DurableObject {
  setValue(val: any): void;
  getValue(): any;
  callCounter(callback: { increment(): Promise<number> }): Promise<number>;
  writeTo(stream: WritableStream, text: string): Promise<void>;

  subscribe(callback: (s: string) => void): void;
  notify(value: string): void;
}

interface WorkerdTestTarget extends TestTarget {
  getDurableObject(name: string): DurableObjectStub<TestDo>;
  getWatchedTarget(): Promise<TestTarget>;
  getWatchedEvents<T>(result: T): {events: string[], result: T};
}

describe("workerd RPC server", () => {
  it("can accept WebSocket RPC connections", async () => {
    let resp = await (<Env>env).testServer.fetch("http://foo", {headers: {Upgrade: "websocket"}});
    let ws = resp.webSocket;
    expect(ws).toBeTruthy();

    ws!.accept();
    let cap = newWebSocketRpcSession<WorkerdTestTarget>(ws!);

    expect(await cap.square(5)).toBe(25);

    {
      let counter = cap.makeCounter(2);
      expect(await counter.increment(3)).toBe(5);
    }

    {
      let counter = new Counter(4);
      expect(await cap.incrementCounter(counter, 9)).toBe(13);
    }

    // Test that we can pass a Durable Object stub over RPC.
    {
      let foo = cap.getDurableObject("foo");
      foo.setValue(123);

      let bar = await cap.getDurableObject("bar");
      bar.setValue("abc");

      expect(await foo.getValue()).toBe(123);
      expect(await bar.getValue()).toBe("abc");
    }

    {
      let baz = cap.getDurableObject("baz");

      let receivedValue: any;

      await baz.subscribe((value: any) => {receivedValue = value});

      await baz.notify("hello");

      expect(receivedValue).toBe("hello");
    }

  })

  it("pipelines calls through a pending Durable Object call", async () => {
    // The server receives a batch all at once, before the Durable Object can reply.
    let cap = newHttpBatchRpcSession<WorkerdTestTarget>(
        new Request("http://foo", {fetcher: (<Env>env).testServer}));
    let result = cap.getWatchedTarget().makeCounter(2).increment(3);
    expect(await cap.getWatchedEvents(result))
        .toStrictEqual({events: ["makeCounter", "increment", "target returned"], result: 5});
  })

  it("disposes arguments once a Durable Object call completes", async () => {
    let resp = await (<Env>env).testServer.fetch("http://foo", {headers: {Upgrade: "websocket"}});
    resp.webSocket!.accept();
    let cap = newWebSocketRpcSession<WorkerdTestTarget>(resp.webSocket!);

    // Disposing the stream before the Durable Object has written to it would abort it.
    let {readable, writable} = new TransformStream();
    let text = new Response(readable).text();
    await cap.getDurableObject("stream").writeTo(writable, "hello");
    expect(await text).toBe("hello");

    let disposed = Promise.withResolvers<void>();
    let counter = Object.assign(new JsCounter(), {[Symbol.dispose]: disposed.resolve});
    await cap.getDurableObject("counter").callCounter(counter);
    await disposed.promise;
  })

  it("forwards capnweb-validate callback stubs to Durable Objects", async () => {
    let resp = await (<Env>env).testServer.fetch("http://foo", {headers: {Upgrade: "websocket"}});
    let ws = resp.webSocket;
    expect(ws).toBeTruthy();

    ws!.accept();
    let cap = newWebSocketRpcSession<WorkerdTestTarget>(ws!);
    let callbackValidator: ServiceValidator = {
      serviceName: "Counter",
      methods: { increment: { args: [], returns: v.number } },
    };
    let account = cap.getDurableObject("validated-forward");
    let vendor = wrapServerTarget(
      {
        connect(callback: { increment(): Promise<number> }): Promise<number> {
          return account.callCounter(callback);
        },
        connectNested(value: {
          callback: { increment(): Promise<number> };
        }): Promise<number> {
          return account.callCounter(value.callback);
        },
      },
      {
        serviceName: "Vendor",
        methods: {
          connect: {
            args: [v.stubOf(callbackValidator)],
            returns: v.number,
          },
          connectNested: {
            args: [v.object({ callback: v.stubOf(callbackValidator) })],
            returns: v.number,
          },
        },
      }
    ) as {
      connect(callback: { increment(): Promise<number> }): Promise<number>;
      connectNested(value: {
        callback: { increment(): Promise<number> };
      }): Promise<number>;
    };

    let callback = new NativeRpcStub(new NativeCounter());
    expect(await vendor.connect(callback)).toBe(1);
    expect(await vendor.connectNested({ callback })).toBe(2);
  })

  it("returns existing stubs from a capnweb-validate target without wrapping them", async () => {
    let counterValidator: ServiceValidator = {
      serviceName: "Counter",
      methods: { increment: { args: [v.number], returns: v.number } },
    };
    let sessionValidator: ServiceValidator = {
      serviceName: "Session",
      methods: {
        getStub: { args: [], returns: v.stubOf(counterValidator) },
        getNestedStub: {
          args: [],
          returns: v.object({ counter: v.stubOf(counterValidator) }),
        },
        getLocalTarget: { args: [], returns: v.stubOf(counterValidator) },
      },
    };

    // Validate the class the way `@validateRpc()` does: wrap its methods in place.
    class Session extends NativeRpcTarget {
      constructor(private stub: NativeRpcStub<NativeCounter>) {
        super();
      }
      getStub() {
        return this.stub.dup();
      }
      getNestedStub() {
        return { counter: this.stub.dup() };
      }
      getLocalTarget() {
        return new NativeCounter(10);
      }
    }
    __validateRpcClass(sessionValidator)(Session);

    let backingStub = new NativeRpcStub(new NativeCounter());
    let session = new NativeRpcStub(new Session(backingStub));

    // A returned stub must reach the caller as the original stub. If it were wrapped in a Proxy,
    // workerd would export the Proxy as a new capability, and calls on it would fail with "The
    // RPC receiver does not implement the method".
    {
      // Pipelined.
      expect(await session.getStub().increment(2)).toBe(2);

      // Awaited first.
      let stub = await session.getStub();
      expect(await stub.increment(2)).toBe(4);

      // Embedded in a returned object.
      let obj = await session.getNestedStub();
      expect(await obj.counter.increment(3)).toBe(7);
    }

    // A returned local RpcTarget is still wrapped, since calls on it are delivered here and
    // nothing else would validate them.
    {
      let local = await session.getLocalTarget();
      expect(await local.increment(5)).toBe(15);
      await expect(local.increment("bad" as unknown as number))
          .rejects.toThrow(/expected number, got string/);
    }
  })

  it("pipelines through a validated method whose return type isn't a plain stub", async () => {
    let counterValidator: ServiceValidator = {
      serviceName: "Counter",
      methods: { increment: { args: [v.number], returns: v.number } },
    };
    let factory = new NativeRpcStub(new CounterFactory());
    class Api extends RpcTarget {
      getNullable() { return factory.getNative(); }
      getAny() { return factory.getNativeEmbedded(); }
    }
    __validateRpcClass({
      serviceName: "Api",
      methods: {
        getNullable: { args: [], returns: v.union([v.stubOf(counterValidator), v.null_]) },
        getAny: { args: [], returns: v.any },
      },
    })(Api);

    let api: any = new RpcStub(new Api());
    expect(await api.getNullable().increment(2)).toBe(2);
    expect(await api.getAny().stub.increment(3)).toBe(3);
  })

  it("can accept HTTP batch RPC connections", async () => {
    let cap = newHttpBatchRpcSession<TestTarget>(
        new Request("http://foo", {fetcher: (<Env>env).testServer}));

    let promise1 = cap.square(6);

    let counter = cap.makeCounter(2);
    let promise2 = counter.increment(3);
    let promise3 = cap.incrementCounter(counter, 4);

    expect(await Promise.all([promise1, promise2, promise3]))
        .toStrictEqual([36, 5, 9]);
  })
});
