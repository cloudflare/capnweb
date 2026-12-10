---
"capnweb-validate": patch
---

Canonicalize symlinked `cwd` prefixes in `capnweb-validate`'s transform context and build driver so files under symlinked directories (such as macOS `/var/folders/...` -> `/private/var/folders/...`) are not silently skipped during Vite/unplugin transforms.
