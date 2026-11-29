/**
 * Core Web Vitals capture (LCP, INP, CLS) for the unified plan's
 * performance requirement: the 75th percentile of each metric, measured in
 * controlled use against the production architecture (activity 4.6).
 *
 * Browser-only and kept out of the core entry point, which Convex also
 * imports. Each value is recorded with `recordMetric` as
 * `web_vitals.lcp`, `web_vitals.inp` or `web_vitals.cls`; the telemetry
 * service stores every measurement (no sampling) in `analytics_metrics`.
 */
import { onCLS, onINP, onLCP, type Metric } from "web-vitals";

import type { TelemetryClient } from "../core/index.js";

export interface WebVitalsOptions {
  /**
   * Route reported with every value. Read once, when the capture starts:
   * web-vitals measures the initial page load only, and CLS and INP are
   * reported when the page is hidden, possibly after client-side
   * navigations, so the route at report time would be the wrong one.
   * Defaults to `location.pathname` at start; pass a route pattern (e.g.
   * "/s/[subdomain]") to group pages with dynamic segments.
   */
  getRoute?: () => string;
  /**
   * Extra dimensions added to every value, e.g. `{ test_session: "..." }`
   * to tell Playwright test sessions apart from other traffic.
   */
  attributes?: Record<string, string | number>;
  /** Trace to link the values to, e.g. the page-load trace. */
  traceId?: string;
}

/** The pieces of the browser this module uses, injectable for tests. */
export interface WebVitalsRuntime {
  onLCP: (callback: (metric: Metric) => void) => void;
  onINP: (callback: (metric: Metric) => void) => void;
  onCLS: (callback: (metric: Metric) => void) => void;
  document: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  window: Pick<Window, "addEventListener" | "removeEventListener">;
  location: Pick<Location, "pathname">;
}

function browserRuntime(): WebVitalsRuntime | null {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  return { onLCP, onINP, onCLS, document, window, location: window.location };
}

/**
 * Capture state, stored on the client object itself under a global symbol.
 * A module-level WeakSet would not do: the React entry and this entry are
 * bundled separately, each with its own copy of this module, so a WeakSet
 * in one copy would not see a client started from the other.
 */
interface CaptureState {
  /** Active `startWebVitals` calls; the flush listeners live while > 0. */
  starts: number;
  removeListeners: (() => void) | null;
}

const STATE_KEY = Symbol.for("@agustinduelli/telemetry-client/web-vitals");

function captureState(client: TelemetryClient): CaptureState | undefined {
  return (client as unknown as Record<symbol, CaptureState | undefined>)[STATE_KEY];
}

function attachState(client: TelemetryClient, state: CaptureState): void {
  Object.defineProperty(client, STATE_KEY, { value: state, enumerable: false });
}

/**
 * Starts reporting LCP, INP and CLS through `client`. A no-op outside a
 * browser.
 *
 * The web-vitals observers are registered once per client, as the library
 * requires (a second registration would report every value twice). The
 * flush-on-hide listeners are reference-counted: each call adds a start and
 * the returned function removes it, so React StrictMode's mount, cleanup and
 * remount (or remounting the component) keeps them attached.
 *
 * INP and CLS are final only when the page is hidden, which is also when
 * web-vitals reports them; the queued batch is then flushed with
 * `keepalive` so the request outlives the page.
 */
export function startWebVitals(
  client: TelemetryClient,
  options: WebVitalsOptions = {},
  runtime: WebVitalsRuntime | null = browserRuntime(),
): () => void {
  if (!runtime) {
    return () => {};
  }

  let state = captureState(client);
  if (!state) {
    state = { starts: 0, removeListeners: null };
    attachState(client, state);

    const route = (options.getRoute ?? (() => runtime.location.pathname))();
    const report = (metric: Metric) => {
      client.recordMetric(
        `web_vitals.${metric.name.toLowerCase()}`,
        metric.value,
        {
          route,
          rating: metric.rating,
          navigation_type: metric.navigationType,
          metric_id: metric.id,
          ...(options.attributes ?? {}),
        },
        options.traceId,
      );
    };
    runtime.onLCP(report);
    runtime.onINP(report);
    runtime.onCLS(report);
  }

  state.starts += 1;
  if (!state.removeListeners) {
    state.removeListeners = addFlushOnHide(client, runtime);
  }

  let stopped = false;
  const captured = state;
  return () => {
    if (stopped) return;
    stopped = true;
    captured.starts -= 1;
    if (captured.starts === 0 && captured.removeListeners) {
      captured.removeListeners();
      captured.removeListeners = null;
    }
  };
}

/**
 * Flushes with keepalive once per hide: Chromium fires both
 * `visibilitychange` (hidden) and `pagehide`, and a second keepalive request
 * would draw from the same 64 KB budget. `pagehide` covers browsers that
 * skip `visibilitychange` on unload (older Safari); becoming visible again
 * re-arms the flush.
 */
function addFlushOnHide(client: TelemetryClient, runtime: WebVitalsRuntime): () => void {
  let flushedThisHide = false;
  const flushOnce = () => {
    if (flushedThisHide) return;
    flushedThisHide = true;
    void client.flush({ keepalive: true });
  };
  const onVisibilityChange = () => {
    if (runtime.document.visibilityState === "hidden") {
      flushOnce();
    } else {
      flushedThisHide = false;
    }
  };
  runtime.document.addEventListener("visibilitychange", onVisibilityChange);
  runtime.window.addEventListener("pagehide", flushOnce);
  return () => {
    runtime.document.removeEventListener("visibilitychange", onVisibilityChange);
    runtime.window.removeEventListener("pagehide", flushOnce);
  };
}
