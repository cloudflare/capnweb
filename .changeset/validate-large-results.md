---
"capnweb-validate": patch
---

Validating large results is much faster. Union members that don't match no longer build an error
each, and results whose type can't contain a stub are no longer searched for stubs.
