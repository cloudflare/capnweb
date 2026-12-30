---
"capnweb": minor
---

Keep promise pipelining working through an `RpcPromise` created from a native `Promise` once it has settled, and fix a leak of stubs captured by `.map()` callbacks. A stub passed into a call inside a `.map()` callback without `.dup()` is now consumed, as documented, unless it is the session's main stub; previously it stayed usable if it came from the same session. Returning a stub or promise from a `.map()` callback now works, instead of failing or ending the session; a stub returned without `.dup()` is consumed too.
