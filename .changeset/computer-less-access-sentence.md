---
"@usine/server": patch
---

When a token has less access than its member, every computer route now says so: "This token has less access than your account. Edit its scopes in Tokens." Before, a computer that couldn't connect showed "This token can't call GET /api/computers/link." The `access.denied` error on these routes has the reason `full_access_required` instead of `token_ceiling`.
