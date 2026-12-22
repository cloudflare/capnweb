---
"capnweb": patch
---

Disposing an `RpcPromise` or a result that nothing is awaiting no longer builds a cancellation
`Error` that could never be observed. This makes pipelined calls and calls to stubs passed as
parameters considerably cheaper.
