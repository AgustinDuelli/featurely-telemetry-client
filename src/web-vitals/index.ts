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
   * Route reported with each value. Defaults to `location.pathname`; pass a
   * route pattern (e.g. "/s/[subdomain]") to group pages with dynamic
   * segments.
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

// web-vitals asks for each on* function to be called once per page load;
// a second registration would report every value twice.
const started = new WeakSet<TelemetryClient>();

/**
 * Starts reporting LCP, INP and CLS through `client`. Safe to call more
 * than once (later calls are ignored) and a no-op outside a browser.
 *
 * INP and CLS are final only when the page is hidden, which is also when
 * web-vitals reports them; the queued batch is then flushed with
 * `keepalive` so the request outlives the page. Returns a function that
 * removes the flush listeners (the web-vitals observers can't be removed).
 */
export function startWebVitals(
  client: TelemetryClient,
  options: WebVitalsOptions = {},
  runtime: WebVitalsRuntime | null = browserRuntime(),
): () => void {
  if (!runtime || started.has(client)) {
    return () => {};
  }
  started.add(client);

  const getRoute = options.getRoute ?? (() => runtime.location.pathname);
  const report = (metric: Metric) => {
    client.recordMetric(
      `web_vitals.${metric.name.toLowerCase()}`,
      metric.value,
      {
        route: getRoute(),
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

  const flushOnHide = () => {
    if (runtime.document.visibilityState === "hidden") {
      void client.flush({ keepalive: true });
    }
  };
  // pagehide covers browsers that skip visibilitychange on unload (Safari).
  const flushOnPageHide = () => {
    void client.flush({ keepalive: true });
  };
  runtime.document.addEventListener("visibilitychange", flushOnHide);
  runtime.window.addEventListener("pagehide", flushOnPageHide);

  return () => {
    runtime.document.removeEventListener("visibilitychange", flushOnHide);
    runtime.window.removeEventListener("pagehide", flushOnPageHide);
  };
}
