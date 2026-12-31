---
"capnweb": patch
---

Release the stubs captured by a `.map()` callback if the callback throws or its result can't be serialized. A stub passed into a call without `.dup()` is now consumed even if the callback fails, unless it is the session's main stub; previously it stayed usable after the error was caught.
