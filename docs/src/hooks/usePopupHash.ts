import { useEffect, useState } from "react";

// Single source of truth for which popup (if any) is open, mirrored in the URL
// hash so refreshing — or opening a shared link — with a popup open reopens it,
// and browser back/forward track it.
//
// Hash scheme (benchmark/harness keys can contain "/", so they are URL-encoded
// via URLSearchParams rather than placed in a path):
//   #create-benchmark              → the "Create a benchmark" modal
//   #create-harness                → the "Create a custom harness" modal
//   #benchmark=<key>               → a benchmark detail modal
//   #benchmark=<key>&report=1      → a benchmark detail modal with its report viewer
//   #harness=<key>                 → a harness detail modal
//
// Section anchors like #benchmarks / #harnesses parse to `null` (no popup).

export type PopupRoute =
  | { kind: "create" }
  | { kind: "create-harness" }
  | { kind: "benchmark"; key: string; report: string | null }
  | { kind: "harness"; key: string }
  | null;

const CREATE_HASH = "create-benchmark";
const CREATE_HARNESS_HASH = "create-harness";
// Fired after a programmatic history change so every usePopupRoute() subscriber
// re-reads the hash (pushState/replaceState do not emit hashchange/popstate).
const POPUP_EVENT = "metabench:popupnav";

export function parsePopupHash(hash: string): PopupRoute {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return null;
  if (raw === CREATE_HASH) return { kind: "create" };
  if (raw === CREATE_HARNESS_HASH) return { kind: "create-harness" };
  const params = new URLSearchParams(raw);
  const benchmark = params.get("benchmark");
  if (benchmark) return { kind: "benchmark", key: benchmark, report: params.get("report") };
  const harness = params.get("harness");
  if (harness) return { kind: "harness", key: harness };
  return null;
}

export function popupHash(route: PopupRoute): string {
  if (!route) return "";
  if (route.kind === "create") return "#" + CREATE_HASH;
  if (route.kind === "create-harness") return "#" + CREATE_HARNESS_HASH;
  const params = new URLSearchParams();
  if (route.kind === "benchmark") {
    params.set("benchmark", route.key);
    if (route.report) params.set("report", route.report);
  } else {
    params.set("harness", route.key);
  }
  return "#" + params.toString();
}

// Push or replace the popup hash, then notify subscribers. Opening a popup
// pushes a history entry (so Back closes it); closing replaces (so closing is
// not re-openable via Forward), matching the original create-benchmark modal.
export function navigatePopup(route: PopupRoute, mode: "push" | "replace") {
  if (typeof window === "undefined") return;
  const base = window.location.pathname + window.location.search;
  const url = base + popupHash(route);
  if (mode === "push") window.history.pushState(null, "", url);
  else window.history.replaceState(null, "", url);
  window.dispatchEvent(new Event(POPUP_EVENT));
}

export function usePopupRoute(): PopupRoute {
  const [route, setRoute] = useState<PopupRoute>(() =>
    typeof window === "undefined" ? null : parsePopupHash(window.location.hash),
  );
  useEffect(() => {
    const sync = () => setRoute(parsePopupHash(window.location.hash));
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    window.addEventListener(POPUP_EVENT, sync);
    // Re-sync once on mount in case the hash changed between the initial render
    // and this effect running.
    sync();
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
      window.removeEventListener(POPUP_EVENT, sync);
    };
  }, []);
  return route;
}
