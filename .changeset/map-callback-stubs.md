---
"capnweb": patch
---

Returning a stub from a `map()` callback no longer breaks the session. Stubs from outside that a
callback uses are now released once the `map()` is sent, instead of when the session ends.
