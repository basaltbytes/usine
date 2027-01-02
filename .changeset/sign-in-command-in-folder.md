---
"@usine/api": minor
"@usine/server": patch
---

The sign-in page, the message of a used or expired sign-in link, and `usine up` without a terminal name the command that works in the instance folder, such as `npm run usine -- sign-in-link`. `GET /api/auth/info` returns it as `signInLinkCommand`, and so does the data of `auth.link_invalid`.
