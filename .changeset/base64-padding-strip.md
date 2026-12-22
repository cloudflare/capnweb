---
"capnweb": patch
---

Sending a `Uint8Array` or other byte value no longer scans the whole base64 string to strip its
padding.
