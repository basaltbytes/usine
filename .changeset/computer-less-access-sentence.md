---
"@usine/server": patch
---

When a token has less access than its member, the instance now says so on every computer route: "This token has less access than you, so it can't use your computers. Use a browser session or a token with all of your access." Before, a computer that couldn't connect showed "This token can't call GET /api/computers/link." The `access.denied` error on these routes has the reason `full_access_required` instead of `token_ceiling`.
