# Agent instructions

## Local CI and Actions cost policy

Read [`.ci/README.md`](.ci/README.md) before changing workflows or pushing. Run the relevant local application checks before every push and report actual results. Keep work-in-progress PRs as drafts. Do not add or re-enable automatic Actions without an explicit owner request. Install the local hook with `node .ci/install-hooks.mjs`; it runs the real checks in `.ci/local-ci.json` and workflow policy before branch pushes. Commit first, then run `node .ci/verify-local.mjs` on the exact clean candidate. Report actual platform coverage and prerequisites.
