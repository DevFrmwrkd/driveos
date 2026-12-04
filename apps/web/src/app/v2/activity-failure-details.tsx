"use client";

import { useEffect } from "react";
import { useQuery } from "convex/react";
import { api } from "@/convexApi";
import { activityFailurePresentation, type ActivityFailure } from "./live-model";

/** Mounted only after a member opens an event whose feed reason is missing. */
export function ActivityFailureLookup({ eventId, fallback, onResult }: { eventId: string; fallback: ActivityFailure; onResult: (failure: ActivityFailure) => void }) {
  const result = useQuery(api.audit.failureDetails, { eventId });
  useEffect(() => {
    if (result === undefined) return;
    const failure = result ? activityFailurePresentation(result) : { ...fallback, reportedError: null, reasonRecorded: false, source: "unavailable" as const };
    if (!failure.reasonRecorded) failure.reason = "No saved failure reason is available for this event.";
    onResult(failure);
  }, [result, fallback, onResult]);
  return result === undefined ? <p role="status">Loading the saved failure report…</p> : null;
}
