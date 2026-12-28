---
"capnweb": patch
---

When a stream chunk can't be serialized, error the stream at the receiving end. Its next read used to hang forever, and the pipe leaked until the session ended.
