# DriveOS V2 workspace pages

The V2 workspace at `/v2` now includes Drives and drive details, Projects and project details, project creation, Cloud storage, Archive, Duplicates, Cleanup, Quarantine, Activity, Agents, Search, Settings and app downloads. Hash deep links and browser back/forward navigation stay within V2. The Open V1 link preserves the corresponding screen and record.

The shared charcoal and sage shell supplies navigation, breadcrumbs, search, scan entry points, workspace identity and sign-out. Existing workflow screens retain their action handlers and approval dialogs under a V2-scoped theme. Activity, Agents and Duplicate review have native V2 layouts. The overview is embedded in the same shell without duplicate navigation.

## Data and approvals

Authentication and workspace membership gates are unchanged. Collections are replaced on navigation and cleared on workspace unmount. The adapter excludes foreign and unscoped rows; detail screens also filter file rows by the active tenant when mounted from V2.

The overview subscribes to workspace context, drives, agents, scan sessions, jobs, audit and analysis status. Other collections load only on pages that need them. Search and detail file queries remain bounded to 200 records. Duplicate review reports its window of up to 100 open groups rather than suggesting a full-catalogue count. Activity and job history explain their existing source windows.

Duplicate quarantine requires an Exact group, an eligible unprotected selected copy, a retained keep copy, an authorized role and explicit approval of the captured paths. Changes to the group or selection fail closed at confirmation. Likely and protected copies explain why they remain review-only. Job receipts survive a group disappearing and require actual complete job records before showing completion; missing, cancelled, failed and partial records remain distinct.

## Verification and release

- Full `npm test`: 502 passed (20 shared, 155 agent, 327 repository tests), no failures or skips.
- Focused V2 model, overview, navigation, duplicate and shell suites: 70 passed after final UI polish.
- Web TypeScript and optimized webpack build.
- Browser review against an owned anonymous localhost backend with synthetic metadata: all pages, populated drive/project details, duplicate selection and approval, plus mobile Settings, Drives and navigation at 390 × 844. No file operation was submitted during UI review.

This is a frontend release through the existing web deployment workflow. It does not deploy Convex functions or change the separately pinned production analysis backend profile.
