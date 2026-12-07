# Automatic local verification and Actions costs

Install this repository's pre-push hook once in each clone/checkout:

```sh
node .ci/install-hooks.mjs
```

The installed hook runs `node .ci/verify-local.mjs --pre-push`. It checks the approved workflow inventory and then executes the real repository checks in `.ci/local-ci.json` before a branch push. Commit the intended changes first: verification requires a clean checkout at the exact commit being pushed and checks that it stays unchanged after every command. A failure, missing prerequisite or push of another checked-out commit stops the push. It never installs dependencies, starts Actions, refreshes policy, deploys or publishes. Tag-only pushes and branch deletions retain their existing release/cleanup path.

To verify a clean committed candidate manually, run:

```sh
node .ci/verify-local.mjs
```

## Prerequisites and coverage

Install the root locked workspaces with `npm ci --ignore-scripts` (Node 22+). Bundling needs no Electron runtime. Use Git history containing the offline regression baselines. Do not reuse dependency workspace links that resolve to a different checkout.

The profile executes these checks in order:

- `node .ci/driveos-tests.mjs` (the same declared npm regression gates, with Node test files serialized and Jest run in band).
- `node node_modules/typescript/bin/tsc -p convex/tsconfig.json --noEmit`.
- `npm run typecheck --workspace=apps/desktop`.
- `node .ci/build-driveos-web.mjs` with `NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210`, `NEXT_PUBLIC_CONVEX_SITE_URL=http://127.0.0.1:3211`, `NEXT_TELEMETRY_DISABLED=1`.
- `npm run build --workspace=apps/desktop`.

Keep all normal hosted OS regression legs and exact main web-deployment/desktop-v* release triggers. Manual Unix interruption checks and privileged Windows case-sensitive NTFS checks remain hosted. Never call convex:dev, convex:deploy, installer or publishing commands from local CI.

The local regression wrapper reads the current root/agent/folder test lists and fails if their supported command shape changes, so new gates cannot silently disappear. It preserves all listed checks and existing timeouts while avoiding CPU/disk contention between test files on this host. Hosted npm scripts and workflows are unchanged. Check the wrapper with `node --test .ci/driveos-test-plan-cases.mjs` after editing it.

The web helper invokes the installed Next CLI directly. On Windows with dependencies on another volume, it builds an exact committed tracked-source projection beside those dependencies. Workspace aliases bind to that projection, and the shared workspace is freshly compiled there with the installed TypeScript compiler before Next. Ignored checkout dist files and dotenv files are never copied. Preparation failures, unsafe TypeScript output paths/links, or tracked source drift stop the build; source hashes are verified and the fresh task-owned projection is cleaned afterward. On the same volume, shared source is compiled before the ordinary Next build. No install, signing, release or deployment command is substituted. Helper fixtures: `node --test .ci/build-next-cases.mjs .ci/driveos-web-build-cases.mjs`.

Record exact commands, failures, skips, tested commit and actual host/platform coverage in the PR. Local checks run on the contributor's host; they cannot replace cross-platform, package, signing or release evidence.

## Existing hooks and enforcement limits

The installer preserves existing custom hooks and hook managers. If it finds one, integrate `node .ci/verify-local.mjs --pre-push` into its pre-push hook, preserving Git's ref-update stdin and all existing checks; do not replace or bypass them. Git hooks are local, require installation and can be bypassed; this is not a GitHub server-side branch rule. No global Git configuration is changed.

## Preserve the approved workflows

- No deployment/release workflow, environment, credential, signing or publishing behavior changes.
- Keep PRs draft during iteration; mark ready only after local checks pass. Existing hosted ready/main/tag checks continue.
- Review `.ci/workflows.json` changes deliberately only when an explicit owner request authorizes workflow edits. Never refresh it to silence the guard.

`workflows.json` pins each tracked workflow's reviewed Git blob ID. The guard checks the policy committed in the same candidate and rejects added, removed, renamed or changed workflows. For an authorized workflow change, review the complete release/cost impact, stage the final YAML, inspect the staged diff, and deliberately update only its approved staged blob ID in the same commit. Existing release/deployment validation remains required.

Helper checks (no hosted Actions):

```sh
node .ci/check-workflows.mjs
node --test .ci/check-workflows.test.mjs
node --test .ci/local-ci-cases.mjs
```
