---
"capnweb": patch
---

Pipeline calls through methods that return a native Workers RPC promise. If a Worker's method returns `this.env.DO.getByName(name).open()`, then calls on the result, such as `api.open().getId()`, are now sent on to the Durable Object immediately, instead of waiting for `open()` to return first.
