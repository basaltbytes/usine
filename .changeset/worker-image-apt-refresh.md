---
"@usine/server": patch
---

The default attempt image has a new tag. The image build reuses cached layers only on the same UTC day, so the image always installs Debian, Chromium, git, and Node.js packages from the archives of the day it was built.
