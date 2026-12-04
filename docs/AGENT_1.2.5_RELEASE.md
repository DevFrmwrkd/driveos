# DriveOS Agent 1.2.5

## What changes

- A dashboard scan request waits when another local DriveOS process is already scanning. It keeps its approval and runs after the scanner becomes available, instead of failing with “Another scan is running.”
- The agent checks again in about one minute after executing work or deferring a busy scan. An idle queue, or a poll that only returns skipped jobs, still backs off to a maximum of 30 minutes. Backend rate-limit instructions remain respected.
- Windows folder tracking handles extended drive paths and watcher notifications more safely. The agent verifies that an alternative folder spelling refers to the same physical directory before adopting it, and holds queued changes if filesystem notifications fail.
- Forgetting a folder preserves the local configuration when authentication, ownership checks, or redirects fail. Older backends remain supported: registration can omit the catalog root, and drive removal falls back to the exact requested path when identity resolution is unavailable.

## The one-click flow stays the same

Click **Scan & Analyze** in the agent. DriveOS scans the tracked folders, tags files automatically, and requests duplicate and cleanup analysis after the scan completes successfully. Results appear in the web dashboard when backend analysis finishes.

Scanning and analysis do not grant approval to move or delete files. Review the suggestions in the dashboard, then approve quarantine or deletion explicitly. Protected-file and keep-copy checks still apply. Background sync remains separate from the explicit Scan & Analyze request.

The backend analysis fixes have already been released separately. This installer delivers the agent fixes to each workstation.

## Operator update guide

DriveOS has no automatic updater. An operator must install this release on each Windows or Mac workstation.

1. Let the current scan finish, then choose **Quit** from the DriveOS tray or menu-bar icon.
2. Download the 1.2.5 installer for that workstation: `DriveOS-Agent-win.exe` on Windows, or `DriveOS-Agent-mac.dmg` on Mac. The Mac package supports Intel and Apple Silicon.
3. Install over the existing application. On Mac, replace the existing DriveOS Agent in Applications. Keep the existing DriveOS profile, configuration, hash cache, and quarantine folders; this update uses the same profile locations as 1.2.4.
4. Open DriveOS. Confirm the same machine name and tracked folders appear. After the agent reconnects, confirm that the dashboard reports agent version **1.2.5**. Resume the agent if it was paused.
5. Click **Scan & Analyze** once and check the results on the website. Approve any proposed file operation only after reviewing it.

Do not uninstall and erase the profile as part of a routine update. Stored connection settings and tracked folders belong to that profile.

## Packaging and verification

These internal installers are unsigned and the Mac package is not notarized. Windows SmartScreen or macOS Gatekeeper may show the existing operating-system trust prompts. Use the official release assets and compare their hashes with `SHA256SUMS`.

Release verification results, download links, and checksums are recorded with the published GitHub release. This document describes intended release behavior; it does not itself certify a completed build or test run.
