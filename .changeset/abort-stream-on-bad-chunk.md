---
"capnweb": patch
---

When a stream chunk, or the error a stream fails with, can't be serialized, error the stream at the receiving end. Its next read used to hang forever, and the pipe leaked until the session ended. As with any other stream error, chunks the receiver hasn't read yet may be dropped.
