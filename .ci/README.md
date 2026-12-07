# Local checks and GitHub Actions cost policy

Before every push, agents must run the local checks relevant to their changes and report the exact commands, failures and skips in the pull request. This includes the application checks below. Do not claim a check passed unless it actually ran.

Keep work-in-progress pull requests as drafts. Mark them ready only after local checks pass and the change is ready for review. Where automatic PR checks already exist, ready pull requests still run them. Superseded running CI may have already consumed minutes; cancellation prevents additional work, not past charges.

## Approved workflow baseline

Keep existing draft-aware regression CI cancellation plus exact main deploy-web and desktop-v* release triggers; tag/manual release has cancel-in-progress:false.

`workflows.json` pins the reviewed Git blob IDs of every tracked Actions workflow. The local guard rejects additions, deletions and content changes unless the reviewed baseline is deliberately updated. Preserve release/deployment triggers, publishing steps, environments and secrets. Do not add automatic pushes, pull requests, schedules, matrices or paid runners without an explicit owner request and review of their cost.

The guard checks committed branch tips using the policy committed in that same tip. It does not parse YAML or execute workflows. Tag pushes and branch deletions are exempt so the local policy does not obstruct release publication. Existing release validation remains required.

## Install and verify locally

The guard needs Git and Node.js 20 or later, uses only Node built-ins, and needs no npm installation. Install the optional checkout-local hook with `node .ci/install-hooks.mjs`. The installer preserves existing Husky/custom hook configuration and refuses to replace custom Git hooks. If it reports an existing hook manager, integrate `node .ci/check-workflows.mjs --pre-push` there without replacing existing checks. Do not bypass an existing hook.

After committing the intended changes, run:

```sh
node .ci/check-workflows.mjs
node --test .ci/check-workflows.test.mjs
```

`--ref <commit>` checks another committed candidate. Uncommitted files are not checked. The optional pre-push hook validates the commits being pushed, not the checkout HEAD. This hook enforces workflow policy only: it does not run the application checks below, and it is checkout-local rather than a GitHub branch rule. Agents must still run the relevant application checks before every push. If a required check cannot run, report the blocker and obtain a review decision before merging.

## Application checks

Use the existing project setup and locked dependencies first. These are the existing commands/checks to choose from according to the changed area; no application command wrappers were added. Report platform coverage and any environment-dependent skips.

- `npm test`
- `npx tsc -p convex/tsconfig.json --noEmit`
- `npm run typecheck --workspace=apps/desktop`
- `npm run build:web`
- `npm run build --workspace=apps/desktop`

## Keep verification separate from operations

- Native Windows/macOS regressions need their native platform; local tests on one OS do not replace matrix evidence.
- Do not run convex:dev/convex:deploy or publish desktop releases in a pre-push check.
- Optional local-index/native-interruption scripts need disposable localhost backend and OS setup.

## Changing an approved workflow

An explicit owner request is required. Review the complete workflow diff and its release/deployment impact first. Stage only the reviewed workflow, inspect its staged diff, and read its exact Git blob ID with `git rev-parse :.github/workflows/<file>.yml`. Update only the corresponding reviewed entry in `.ci/workflows.json` and commit both files together. Review additions and removals explicitly, including a newly empty inventory. Never refresh the approval list automatically to silence a failure. Repeat the guard and its tests on the committed candidate.
