---
"@usine/core": patch
"@usine/engine": patch
"@usine/durable": patch
---

A retry can report an issue that an earlier attempt of the same run opened. Verification rejects issues created between attempts or during overlapping work by the same agent on the same item in another run. Comments and reviews still belong to individual attempts.
