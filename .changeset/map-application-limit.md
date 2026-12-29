---
"capnweb": minor
---

Limit how many elements the `map()` calls in one incoming message can be applied to, 100,000 in total by default. This keeps a small message with nested maps from multiplying into exponential work on the receiver. A `map()` that would exceed the limit is rejected; the session stays open.

This also affects a single flat `map()` over more than 100,000 elements, which used to work. If you need that, raise `limits.maxMapApplications` in the options of the session that receives the `map()`. `RpcLimits` has a new required field, `maxMapApplications`, so code that builds a complete `RpcLimits` object must set it; `RpcSessionOptions.limits` is still partial.
