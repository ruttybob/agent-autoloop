# Hybrid fork: track upstream, disable by configuration, upstream i18n for English

This repo is a personal fork of the actively developed KKKKhazix/agent-autoloop.
We keep merging upstream instead of hard-forking: plugins we do not use
(claude, codex, zcode, feishu) stay in the repo but are never named in our
config or rules — `loadPlugin` (host/plugins.ts) imports a plugin only when it
is configured, so unused plugins cost nothing at runtime and upstream merges
stay clean. English comes from the upstream `i18n/en` branch (`lang: "en"` in
config) rather than rewriting strings in place; README.en.md is the docs entry
point. Deleting files or hardcoding translations would conflict with every
upstream merge, which is exactly what this strategy avoids.

Configured surface: agents acp/command/dsh (+ pi adapter of our own), channels
desktop/webhook (+ a telegram channel of our own), sources github/gitlab, and
the delivery pipeline enabled for agent-reviewed PR merges.
