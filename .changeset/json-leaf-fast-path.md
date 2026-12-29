---
"capnweb": patch
---

Serializing and deserializing objects and arrays is faster: strings, booleans, finite numbers and
`null` are now copied through without a recursive call for each one.
