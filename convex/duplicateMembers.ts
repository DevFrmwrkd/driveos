// Stored copy details on duplicate groups (PR B). The SQL engine writes the
// first copies of each group (most trusted first); cleanup keeps them in step
// with fileIds; Duplicate Center reads them for workspaces on Turso, so it
// stays a live query without reading file rows. No functions are registered.
import { protectedFile } from "./jobUtils";

export const MAX_STORED_MEMBERS = 20;

export interface StoredMember {
  id: string; path: string; machineId?: string; driveId?: string;
  source: string; classification: string; sizeBytes: number; protected: boolean;
}

export function storedMember(file: any): StoredMember {
  return { id: String(file._id), path: file.path, ...(file.machineId ? { machineId: String(file.machineId) } : {}),
    ...(file.driveId ? { driveId: String(file.driveId) } : {}), source: file.source, classification: file.classification,
    sizeBytes: file.sizeBytes, protected: Boolean(protectedFile(file)) };
}
