# DriveOS Agent 1.2.6

## What changes

- The web dashboard tracks Scan & Analyze by computer and drive, showing scan progress separately from backend analysis. Activity details explain recorded failures and the next step to take.
- Duplicate results are available from Drives and Maintenance, with computer and drive labels for each available copy.
- Copy a file path, or choose Open in File Explorer / Finder on the computer that owns the file. The desktop app checks the connected workspace, machine and tracked folder, then asks before opening the directory. A link cannot open another computer's directory remotely.
- The dashboard update notice links to the 1.2.6 Windows and Mac installers. Scanning remains compatible with 1.2.5; the new folder-opening integration requires 1.2.6 or later.

## The one-click flow

Click **Scan & Analyze** in the desktop app. DriveOS scans tracked folders, tags files automatically and requests analysis after a successful scan. Check **Maintenance → Scan & Analyze** on the website to distinguish scanning, waiting for analysis, completion and failure. Expand Activity details for the recorded cause when a job fails.

Results can take longer than the local scan. This release adds visibility; it does not claim to eliminate every backend analysis timeout. A scan's success does not by itself mean analysis has completed.

File changes still require approval. Review duplicate and cleanup suggestions before approving quarantine, restore or permanent deletion. Opening a directory does not approve a file operation.

## Operator update guide

There is no automatic updater. Install this release on each workstation.

1. Let the current scan finish, then choose **Quit** from the DriveOS tray or menu-bar icon.
2. Download `DriveOS-Agent-win.exe` on Windows or `DriveOS-Agent-mac.dmg` on Mac from the official **desktop-v1.2.6** GitHub release. The Mac application supports Intel and Apple Silicon.
3. Install over the existing application. On Mac, replace DriveOS Agent in Applications. Keep the existing profile, connection settings, tracked folders, hash cache, operation journals and quarantine folders.
4. Open DriveOS and confirm the same computer and tracked folders. Resume if paused. After reconnecting, check that the dashboard reports **1.2.6**.
5. Click **Scan & Analyze** once. Follow the scan and analysis stages on the website. Review suggested file operations before approving them.
6. To open a file's location, use the website on its owning computer with the drive connected. Choose **Open in File Explorer** or **Open in Finder**, allow the browser to open DriveOS if prompted, then review the app's confirmation. Windows opens the containing directory; highlighting the file depends on the operating system.

Do not erase the profile or quarantine folders during a routine update.

## Packaging and verification

These internal Windows and Mac installers retain the existing unsigned distribution; the Mac application is not notarized. Use official assets and compare their hashes with `SHA256SUMS`.

The published release includes native verification reports, UI evidence and rollout test results. This document describes the release; completion is recorded only after the artifacts and deployed flows have been verified.
