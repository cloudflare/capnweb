---
"capnweb": patch
---

Cap how many elements the map() instructions in one incoming message are applied to (`limits.maxMapApplications`, default 100,000), so nested maps from a peer can no longer cost exponential CPU time.
