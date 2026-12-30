---
'@psb/git-service': patch
'@psb/project-io': patch
'@psb/site-runtime': patch
'@psb/skill-cli': patch
'@psb/ui-kit': patch
---

Resolve 58 verified read-only audit findings (plus Issues #43 and #48) across Light Studio packages and apps: fix Node `autoSelectFamily` lookup in `deploy-check`, multi-locale self-hosted `web-release` gateway layout and index rollback safety, Git forward-restore rollback and hook suppression, `.txn/session-write.lock` atomic reclaim and trash symlink containment, `deploy-sync` deletion/path/OSS-prefix hardening, MCP session/frame-queue/proposal-engine guards, `Select` accessibility props and neutral default labels, and mobile `.psb-brand` truncation.
