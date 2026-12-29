---
"capnweb": patch
---

Returning a stub from a `map()` callback no longer breaks the session. If a callback fails, the
stubs it captured are now released.
