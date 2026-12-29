---
"capnweb-validate": patch
---

Check leaf properties of an object type before nested ones, so a union branch whose discriminant does not match fails before re-validating a shared recursive subtree.
