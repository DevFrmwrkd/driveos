// File-catalog reads for the dashboard (PR B, decision D8).
//
// A workspace on Turso cannot serve file rows from live Convex queries, so
// these hooks read through filesRead.* actions and reload when the small
// catalogState { mode, version } subscription moves (the version moves after
// each Turso write lands): with a 3-second debounce (first and last change),
// when the arguments change, and when the window regains focus. The last
// rows stay on screen while a reload runs.
//
// Older backends (production before its PR B update) have no filesRead
// module. One probe per session detects "Could not find public function" and
// keeps the original Convex queries and mutations.
import { useCallback, useEffect, useRef, useState } from "react";
import { useAction, useConvex, useMutation, useQuery } from "convex/react";
import { api } from "@/convexApi";

export type CatalogMode = "convex" | "dual" | "turso";
export interface CatalogState { mode: CatalogMode | "loading"; version: number; legacyBackend: boolean }
export const RELOAD_DEBOUNCE_MS = 3000;
export const PREVIEW_PAGE = 500;

export function isMissingFunctionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /Could not find public function/i.test(message);
}

type QueryClient = { query: (reference: any, args: any) => Promise<unknown> };
const probes = new WeakMap<object, Promise<boolean>>();
const probed = new WeakMap<object, boolean>();

/**
 * Resolves true when this backend serves filesRead (PR B), false for an
 * older backend. Asked once per client; another error (offline, signed out)
 * is not cached, and lets the normal subscription report it.
 */
export function probeCatalogSupport(client: QueryClient): Promise<boolean> {
  let probe = probes.get(client);
  if (!probe) {
    probe = client.query(api.filesRead.catalogState, {}).then(() => true, (error: unknown) => {
      if (isMissingFunctionError(error)) return false;
      probes.delete(client);
      return true;
    }).then(supported => { probed.set(client, supported); return supported; });
    probes.set(client, probe);
  }
  return probe;
}

export function useCatalogState(): CatalogState {
  const convex = useConvex() as unknown as QueryClient;
  const [supported, setSupported] = useState<boolean | null>(() => probed.get(convex) ?? null);
  useEffect(() => {
    let live = true;
    probeCatalogSupport(convex).then(value => { if (live) setSupported(value); });
    return () => { live = false; };
  }, [convex]);
  const state = useQuery(api.filesRead.catalogState, supported ? {} : "skip");
  if (supported === false) return { mode: "convex", version: 0, legacyBackend: true };
  if (!state) return { mode: "loading", version: 0, legacyBackend: false };
  return { mode: state.mode as CatalogMode, version: state.version, legacyBackend: false };
}

type Timers = { now?: () => number; setTimer?: (run: () => void, ms: number) => unknown; clearTimer?: (timer: unknown) => void };

/** Leading + trailing debounce: the first change loads at once; changes inside the window load once at its end. */
export function createReloader(load: () => void, options: Timers & { debounceMs?: number } = {}) {
  const debounce = options.debounceMs ?? RELOAD_DEBOUNCE_MS;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let last = -Infinity;
  let timer: unknown = null;
  return {
    trigger() {
      if (timer !== null) return;
      const wait = last + debounce - now();
      if (wait <= 0) { last = now(); load(); return; }
      timer = setTimer(() => { timer = null; last = now(); load(); }, wait);
    },
    dispose() { if (timer !== null) clearTimer(timer); timer = null; },
  };
}

function useReloadingAction<T>(enabled: boolean, call: () => Promise<T>, key: string, version: number): T | undefined {
  const [data, setData] = useState<{ key: string; value: T } | null>(null);
  const callRef = useRef(call);
  callRef.current = call;
  const sequence = useRef(0);
  const load = useCallback(() => {
    const id = ++sequence.current;
    // A failed reload keeps the last rows on screen.
    callRef.current().then(value => { if (id === sequence.current) setData({ key, value }); }, () => undefined);
  }, [key]);
  const seenVersion = useRef(version);
  // Enabling or new arguments load at once; that load already covers this version.
  useEffect(() => { if (enabled) { seenVersion.current = version; load(); } }, [enabled, load]);
  const reloader = useRef<ReturnType<typeof createReloader> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const next = createReloader(load);
    reloader.current = next;
    return () => next.dispose();
  }, [enabled, load]);
  useEffect(() => {
    if (!enabled || seenVersion.current === version) return;
    seenVersion.current = version;
    reloader.current?.trigger();
  }, [enabled, version]);
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled, load]);
  // Rows for other arguments (another drive) are never shown as these.
  return enabled && data?.key === key ? data.value : undefined;
}

export type CatalogFilesArgs = { limit?: number; driveId?: string; projectId?: string; classification?: string; riskLevel?: string };

/** files.list on Convex, or filesRead.list for a workspace on Turso. */
export function useCatalogFiles(args: CatalogFilesArgs | "skip"): any[] | undefined {
  const state = useCatalogState();
  const turso = state.mode === "turso";
  const legacy = useQuery(api.files.list, args === "skip" || turso || state.mode === "loading" ? "skip" : args);
  const list = useAction(api.filesRead.list);
  const key = args === "skip" ? "" : JSON.stringify(args);
  const remote = useReloadingAction(turso && args !== "skip", () => list(args as CatalogFilesArgs), key, state.version);
  return turso ? remote : legacy;
}

/** cleanup.previewFiles on Convex, or filesRead.preview (500 ids per call) for a workspace on Turso. */
export function useCatalogPreview(fileIds: string[] | "skip"): any[] | undefined {
  const state = useCatalogState();
  const turso = state.mode === "turso";
  const legacy = useQuery(api.cleanup.previewFiles, fileIds === "skip" || turso || state.mode === "loading" ? "skip" : { fileIds });
  const preview = useAction(api.filesRead.preview);
  const key = fileIds === "skip" ? "" : JSON.stringify(fileIds);
  const remote = useReloadingAction(turso && fileIds !== "skip", async () => {
    const ids = fileIds as string[];
    const out: any[] = [];
    for (let i = 0; i < ids.length; i += PREVIEW_PAGE) out.push(...await preview({ fileIds: ids.slice(i, i + PREVIEW_PAGE) }));
    return out;
  }, key, state.version);
  return turso ? remote : legacy;
}

/** Cleanup approval: the action (reads rows from Turso) for a workspace on Turso, the mutation otherwise. */
export function useQueueQuarantine() {
  const state = useCatalogState();
  const mutation = useMutation(api.cleanup.queueQuarantine);
  const action = useAction(api.cleanupActions.queueQuarantine);
  // Same arguments and result shape; the action reads file rows from Turso first.
  return (state.mode === "turso" ? action : mutation) as typeof mutation;
}

export function useQueueRecommendations() {
  const state = useCatalogState();
  const mutation = useMutation(api.cleanup.queueRecommendations);
  const action = useAction(api.cleanupActions.queueRecommendations);
  return (state.mode === "turso" ? action : mutation) as typeof mutation;
}
