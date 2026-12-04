# File location tools — December 4, 2026

## Behavior

Both Duplicate Center layouts show **Copy path** and the owning computer/drive beside each comparison location. For supported local locations, **Open in Finder / File Explorer** hands a `driveos://reveal` link to the installed desktop app. The link contains only the exact path and deployment/workspace/computer identities, never a token. It does not queue an agent job or change a file.

The desktop verifies its live token-bound identity against its configured backend, checks that the regular file is inside a locally tracked folder, and presents a **Show in folder / Cancel** dialog with Cancel as the default. After approval, it repeats the identity and path checks, then asks the file manager to reveal the file. It never opens the file itself. Wrong computers/workspaces, unsupported network paths, missing drives/files, traversal, device paths, and symbolic-link escapes are refused. Local availability is checked by the desktop; the browser does not claim to know which computer the user is on.

Cloud/unknown locations remain copy-only. Clipboard failure leaves the displayed path available for manual copying. The browser explains that opening requires a desktop release with this feature; published **1.2.5 does not support it**. Web links are not automatically launched on render or subscription updates.

## Verification

The joined test follows this boundary sequence:

| Boundary | Evidence |
| --- | --- |
| Tenant-owned file → location metadata | Actual authenticated duplicate reader returns path, source, tenant, and machine without extra catalogue queries, writes, or foreign files. |
| Metadata → rendered controls | Actual V1/V2 components show independent keeper/copy computer labels and machine-bound links; no mutation occurs while rendering or reviewing. |
| Browser link → desktop request | Real web URL encoder and desktop parser agree on encoded paths and canonical deployment origins, including `.convex.site` / `.convex.cloud`. |
| Desktop → agent → identity HTTP | The joined test spawns the real built CLI against an owned loopback server using a synthetic token. Only `/api/agentIdentity` is called; normal status remains local. Backend-handler tests ignore spoofed IDs and reject missing/revoked credentials. |
| Identity → local file | Actual filesystem reads resolve a synthetic file within a synthetic tracked root. The queue rechecks after approval, rejects another computer before prompting, and never changes media/configuration. |
| Lifecycle → native boundary | Actual desktop `main.ts` executes with injected Electron boundaries for Windows cold launch/second instance and macOS `open-url`. Tests verify Cancel default, serialized/deduplicated handoffs, packaged-only registration, and `showItemInFolder` dispatch. |
| Native installation and OS UI | **Not validated here:** installing/registering a new Windows/Mac build and the real Finder/File Explorer launch. The tests deliberately inject native confirmation/reveal and do not change the user's installed app or protocol association. |

Reproduce the focused boundary tests with `npm run test:folder-reveal`. This builds the agent, then runs desktop protocol, web component/link, and joined CLI/HTTP/filesystem tests. They are also included in `npm test`.

Results after review fixes: **694 full regression tests passed**, zero failures/skips (20 shared, 169 agent, 470 backend/web/script, 35 folder-opening tests). The 35 folder-opening tests comprise 23 desktop, 11 web helper/component, and one joined real CLI/HTTP/filesystem test; additional HTTP authority, metadata, agent identity/transport, and V1/V2 integration cases run in the existing suites. The separate real backend/agent/browser suite also passed all 39 functional checks after the fixes.

The served offline preview passed **four new browser behavior checks and three viewport checks (1280/390/320px)**: exact protocol metadata, real clipboard write/read, intercepted native link with explicit preview notice, and missing-ownership copy-only state. The previous 13 navigation checks plus three viewports also passed again. There were no runtime/CSP errors, external requests, or API calls. Preview links are deliberately intercepted so they cannot launch the user's installed 1.2.5 app; its backend origin is only encoded in the sample URL. The preview server remains on `127.0.0.1:3290` for review.

Additional coverage includes wrong tenant/backend, missing identity, revoked tokens, older/offline backends, redirects, oversized streaming responses, unsafe Windows/POSIX paths, actual Windows temporary filesystem/junction containment, cloud/unknown copy-only states, clipboard failure, and scope changes while the native confirmation is open. A 4 KiB identity-response limit cancels oversized responses rather than consuming a full stream. The identity route uses the existing authenticated HTTP wrapper and rate limiter; it does not register a machine, refresh its heartbeat, scan, analyze, queue jobs, or mutate catalogue records.

Desktop TypeScript, Convex TypeScript, the desktop main/preload bundle, and the dashboard production Webpack build pass. The local Webpack choice is the existing dependency-junction workaround; bundler configuration is unchanged. Platform path/lifecycle tests do not substitute for native macOS installer validation.

The review fix compares actual ancestor directory identities with bigint inode/device values rather than trusting Windows' case-folded path comparison. Tests distinguish case-sensitive sibling directories, preserve normal case aliases, reject identity precision/collision/failure cases, and use the real Windows filesystem for junction/root-alias checks. `scripts/test-native-folder-case-sensitive.mjs` is also wired into Windows CI; its local attempt failed to create the case-sensitive fixture with **“The request is not supported.”** It is a pending native check, not a passing regression or silent skip.

The identity suite now honors the release verifier's packaged-entry override, including `ELECTRON_RUN_AS_NODE=1`. Invalid/older overrides cannot silently use checkout code. All 12 identity cases pass against a fresh bundled agent under Node. No native Electron runtime was available locally, so this does not claim a newly validated installer payload under Electron.

## Hosted native validation

The desktop workflow supports `validation_only=true` (the manual default): it builds and verifies fresh Windows/Mac artifacts while skipping the entire release/tag staging job. No version bump or publication is needed to run these checks. The native GUI gate launches the exact extracted packaged app with a private disconnected profile on a disposable hosted runner, then supplies a synthetic loopback identity configuration. It exercises registered OS protocol dispatch, wrong-computer refusal, Cancel defaults, live identity rechecks, and actual Finder/File Explorer selection of an unchanged synthetic file. Only native confirmation responses are automated through the owned main-process debugger; that automation is labeled in the report. Missing OS/Automation support fails validation.

The Windows acceptance condition is a newly opened containing-directory view listing the exact physical synthetic file, with no matching view open before approval. The helper never opens that folder or selects its file. File highlighting is recorded separately: Electron's documented Windows fallback opens the containing directory even when selection is unavailable. Mac continues proving actual Finder selection. This tests the requested directory-opening behavior without treating optional highlighting as a required feature or mistaking a prepared folder view for application success.

Windows validates the packaged startup association before adding the owned test profile to the runner-only protocol command. Mac registers the extracted app with LaunchServices. The native NTFS check selects and verifies a SystemDrive NTFS temporary directory, avoiding a runner's ReFS workspace. Installer payload identity and Mac universal architectures retain the existing NSIS extraction / DMG mounting checks. Run-specific results and exact commit provenance are recorded in PR #78 and `verification-win.json` / `verification-mac.json` workflow artifacts.

## Release requirements

Keep PR #78 a draft. Nothing is merged, deployed, installed, or published by this work. Before rollout, validate Windows and macOS installer protocol registration and native reveal using synthetic files, assign a new desktop version, and publish/install that release through the normal approved process. Do not replace the published 1.2.5 assets.

Roll out the backend first for `agentIdentity` and the duplicate location metadata. Coordinate the new desktop installer and dashboard update so users have the registered handler; retain the on-page update/fallback explanation. Backend/desktop pairing is required for live identity verification. Old backends or disconnected desktop apps refuse the reveal rather than using stale cached identity. No production export, catalogue migration, deletion, or new database index is needed.

The implementation follows Electron's [deep-link lifecycle](https://www.electronjs.org/docs/latest/tutorial/launch-app-from-url-in-another-app) and [`showItemInFolder`](https://www.electronjs.org/docs/latest/api/shell#shellshowiteminfolderfullpath) APIs.
