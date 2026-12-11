/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as ResendOTP from "../ResendOTP.js";
import type * as access from "../access.js";
import type * as activityFailure from "../activityFailure.js";
import type * as activityMessage from "../activityMessage.js";
import type * as admin from "../admin.js";
import type * as agentArgs from "../agentArgs.js";
import type * as agentAuth from "../agentAuth.js";
import type * as analysisRunner from "../analysisRunner.js";
import type * as analysisSql from "../analysisSql.js";
import type * as analysisWorkspace from "../analysisWorkspace.js";
import type * as archive from "../archive.js";
import type * as audit from "../audit.js";
import type * as auth from "../auth.js";
import type * as catalogAnalysis from "../catalogAnalysis.js";
import type * as catalogObservations from "../catalogObservations.js";
import type * as catalogOutbox from "../catalogOutbox.js";
import type * as catalogOutboxQueue from "../catalogOutboxQueue.js";
import type * as catalogPlanner from "../catalogPlanner.js";
import type * as catalogWrites from "../catalogWrites.js";
import type * as cleanup from "../cleanup.js";
import type * as cleanupActions from "../cleanupActions.js";
import type * as cloud from "../cloud.js";
import type * as compaction from "../compaction.js";
import type * as crons from "../crons.js";
import type * as demoSeedPolicy from "../demoSeedPolicy.js";
import type * as drives from "../drives.js";
import type * as duplicateMembers from "../duplicateMembers.js";
import type * as duplicateResolution from "../duplicateResolution.js";
import type * as duplicates from "../duplicates.js";
import type * as emails from "../emails.js";
import type * as fileCatalog from "../fileCatalog.js";
import type * as files from "../files.js";
import type * as filesBackend from "../filesBackend.js";
import type * as filesRead from "../filesRead.js";
import type * as filesStore from "../filesStore.js";
import type * as filesStoreActions from "../filesStoreActions.js";
import type * as filesStoreConfig from "../filesStoreConfig.js";
import type * as filesStoreDevSeed from "../filesStoreDevSeed.js";
import type * as filesStoreHttp from "../filesStoreHttp.js";
import type * as filesStoreJobs from "../filesStoreJobs.js";
import type * as filesStoreProvision from "../filesStoreProvision.js";
import type * as filesStorePurge from "../filesStorePurge.js";
import type * as filesStoreRows from "../filesStoreRows.js";
import type * as filesStoreTokens from "../filesStoreTokens.js";
import type * as http from "../http.js";
import type * as invitations from "../invitations.js";
import type * as jobLease from "../jobLease.js";
import type * as jobUtils from "../jobUtils.js";
import type * as keepCopy from "../keepCopy.js";
import type * as projects from "../projects.js";
import type * as rateLimits from "../rateLimits.js";
import type * as recommendations from "../recommendations.js";
import type * as retention from "../retention.js";
import type * as scans from "../scans.js";
import type * as seed from "../seed.js";
import type * as settings from "../settings.js";
import type * as tenants from "../tenants.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  ResendOTP: typeof ResendOTP;
  access: typeof access;
  activityFailure: typeof activityFailure;
  activityMessage: typeof activityMessage;
  admin: typeof admin;
  agentArgs: typeof agentArgs;
  agentAuth: typeof agentAuth;
  analysisRunner: typeof analysisRunner;
  analysisSql: typeof analysisSql;
  analysisWorkspace: typeof analysisWorkspace;
  archive: typeof archive;
  audit: typeof audit;
  auth: typeof auth;
  catalogAnalysis: typeof catalogAnalysis;
  catalogObservations: typeof catalogObservations;
  catalogOutbox: typeof catalogOutbox;
  catalogOutboxQueue: typeof catalogOutboxQueue;
  catalogPlanner: typeof catalogPlanner;
  catalogWrites: typeof catalogWrites;
  cleanup: typeof cleanup;
  cleanupActions: typeof cleanupActions;
  cloud: typeof cloud;
  compaction: typeof compaction;
  crons: typeof crons;
  demoSeedPolicy: typeof demoSeedPolicy;
  drives: typeof drives;
  duplicateMembers: typeof duplicateMembers;
  duplicateResolution: typeof duplicateResolution;
  duplicates: typeof duplicates;
  emails: typeof emails;
  fileCatalog: typeof fileCatalog;
  files: typeof files;
  filesBackend: typeof filesBackend;
  filesRead: typeof filesRead;
  filesStore: typeof filesStore;
  filesStoreActions: typeof filesStoreActions;
  filesStoreConfig: typeof filesStoreConfig;
  filesStoreDevSeed: typeof filesStoreDevSeed;
  filesStoreHttp: typeof filesStoreHttp;
  filesStoreJobs: typeof filesStoreJobs;
  filesStoreProvision: typeof filesStoreProvision;
  filesStorePurge: typeof filesStorePurge;
  filesStoreRows: typeof filesStoreRows;
  filesStoreTokens: typeof filesStoreTokens;
  http: typeof http;
  invitations: typeof invitations;
  jobLease: typeof jobLease;
  jobUtils: typeof jobUtils;
  keepCopy: typeof keepCopy;
  projects: typeof projects;
  rateLimits: typeof rateLimits;
  recommendations: typeof recommendations;
  retention: typeof retention;
  scans: typeof scans;
  seed: typeof seed;
  settings: typeof settings;
  tenants: typeof tenants;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
