# Vendored deterministic kernels

`lib/taihe/verify/vendor/` in this package contains unmodified copies of these MIT-licensed files
from the upstream package [`@dsm93721/dsh-superop`](https://github.com/DSM93721/dsh-superop) (version 0.24.0):

- `mathx.mjs`
- `logic.mjs`
- `cite.mjs`
- `lock.mjs`
- `claim.mjs`
- `risk.mjs`
- `team.mjs`
- `code.mjs`
- `change.mjs`

The upstream license is retained as `vendor/LICENSE-superop.txt` (Copyright (c) 2026 DSM93721). This package
imports these files only through its own `lib/taihe/verify/index.mjs`; it does not
resolve, import, or require the `@dsm93721/dsh-superop` package at runtime.
The `inference:check` operation is original to `taihe`.
