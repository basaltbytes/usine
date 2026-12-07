---
"@usine/github": patch
"@usine/server": patch
---

When GitHub refuses a request with HTTP 403 and an `X-GitHub-SSO` header, because the token isn't authorized for an organization's SAML single sign-on, the error message says so and includes GitHub's link to authorize the token, for example `GitHub returned HTTP status 403: the organization requires SAML single sign-on for this token. Open https://github.com/orgs/acme/sso?authorization_request=… to authorize it; the link expires after one hour.` Poll failures, label failures, and attempt credential failures show this message instead of a bare 403. A rate limit on the same response is still reported as a rate limit.
