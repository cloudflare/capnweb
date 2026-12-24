---
"capnweb-validate": patch
---

Fix pipelined calls being refused as undeclared when a validated method or getter returns a native Workers RPC promise whose declared type isn't a single RPC interface, such as `Promise<UserSession | AdminSession>`, `any` or `unknown`.
