export const V2_SCREENS = [
  "overview",
  "drives",
  "drive",
  "projects",
  "project",
  "scans",
  "duplicates",
  "cleanup",
  "quarantine",
  "cloud",
  "archive",
  "search",
  "settings",
  "wizard",
  "download",
  "activity",
  "agents",
] as const;
export type V2Screen = (typeof V2_SCREENS)[number];
export type V2Route = { screen: V2Screen; params: { id?: string } };
const screens = new Set<string>(V2_SCREENS);
const overview = (): V2Route => ({ screen: "overview", params: {} });

export function routeForScreen(
  screen: string,
  params: { id?: string } = {},
): V2Route {
  if (screen === "dashboard") return overview();
  if (!screens.has(screen)) return overview();
  if (screen === "duplicates" && params.id !== undefined) {
    const id = params.id;
    // An invalid drive filter must never silently open all duplicate groups.
    if (!id || /[\s\u0000-\u001f\u007f/#?<>]/.test(id) || id.length > 256)
      return overview();
    return { screen, params: { id } };
  }
  if (screen === "drive" || screen === "project") {
    const id = params.id;
    if (!id || /[\s\u0000-\u001f\u007f/#?<>]/.test(id) || id.length > 256)
      return { screen: screen === "drive" ? "drives" : "projects", params: {} };
    return { screen, params: { id } };
  }
  return { screen: screen as V2Screen, params: {} };
}

export function routeFromHash(hash: string): V2Route {
  const raw = hash.replace(/^#/, "");
  if (!raw.trim()) return overview();
  const pieces = raw.split("/");
  if (pieces.length > 2) return overview();
  try {
    return routeForScreen(
      pieces[0],
      pieces.length === 2 ? { id: decodeURIComponent(pieces[1]) } : {},
    );
  } catch {
    return overview();
  }
}

export function routeToHash(route: V2Route): string {
  const normalized = routeForScreen(route.screen, route.params);
  return (
    "#" +
    normalized.screen +
    (normalized.params.id ? "/" + encodeURIComponent(normalized.params.id) : "")
  );
}

export function activeNavigation(route: V2Route): V2Screen {
  return route.screen === "drive"
    ? "drives"
    : route.screen === "project" || route.screen === "wizard"
      ? "projects"
      : route.screen;
}

type RouteSource = {
  location: { hash: string };
  addEventListener: (
    type: "hashchange" | "popstate",
    callback: () => void,
  ) => void;
  removeEventListener: (
    type: "hashchange" | "popstate",
    callback: () => void,
  ) => void;
};
export function watchRoutes(
  source: RouteSource,
  onRoute: (route: V2Route) => void,
) {
  const sync = () => onRoute(routeFromHash(source.location.hash));
  sync();
  source.addEventListener("hashchange", sync);
  source.addEventListener("popstate", sync);
  return () => {
    source.removeEventListener("hashchange", sync);
    source.removeEventListener("popstate", sync);
  };
}
