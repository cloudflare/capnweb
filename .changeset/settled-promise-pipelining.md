---
"capnweb": patch
---

Preserve same-session promise pipelining for calls made through a settled `RpcPromise` created from a native `Promise`, and release same-session import captures after `sendMap()`.
