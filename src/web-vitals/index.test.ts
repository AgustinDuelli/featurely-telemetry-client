import { describe, expect, it, vi } from "vitest";
import type { Metric } from "web-vitals";

import { createTelemetryClient, type WireEventBatch } from "../core/client.js";
import { startWebVitals, type WebVitalsRuntime } from "./index.js";

function setup() {
  const calls: Array<{ init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
    calls.push({ init });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  const client = createTelemetryClient({
    endpoint: "https://telemetry.example.com/v1/traces",
    apiKey: "k",
    serviceName: "featurely-web",
    environment: "production",
    batch: { maxSize: 100, flushIntervalMs: 60_000 },
    fetchImpl,
  });

  const callbacks: Record<string, (metric: Metric) => void> = {};
  const listeners: Record<string, () => void> = {};
  const document = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (type: string, fn: () => void) => {
      listeners[type] = fn;
    },
    removeEventListener: (type: string) => {
      delete listeners[type];
    },
  };
  const runtime = {
    onLCP: (cb: (metric: Metric) => void) => (callbacks.LCP = cb),
    onINP: (cb: (metric: Metric) => void) => (callbacks.INP = cb),
    onCLS: (cb: (metric: Metric) => void) => (callbacks.CLS = cb),
    document,
    window: {
      addEventListener: (type: string, fn: () => void) => {
        listeners[type] = fn;
      },
      removeEventListener: (type: string) => {
        delete listeners[type];
      },
    },
    location: { pathname: "/s/cafe" },
  } as unknown as WebVitalsRuntime;

  return { client, calls, callbacks, listeners, document, runtime };
}

const metric = (name: Metric["name"], value: number, rating: Metric["rating"]): Metric =>
  ({ name, value, rating, navigationType: "navigate", id: `v5-${name}`, delta: value, entries: [] }) as unknown as Metric;

const batchOf = (init: RequestInit) => JSON.parse(init.body as string) as WireEventBatch;

describe("startWebVitals", () => {
  it("records LCP, INP and CLS as metric events with their dimensions", async () => {
    const { client, calls, callbacks, runtime } = setup();
    startWebVitals(client, { attributes: { test_session: "s-1" } }, runtime);

    callbacks.LCP!(metric("LCP", 1830, "good"));
    callbacks.INP!(metric("INP", 240, "needs-improvement"));
    callbacks.CLS!(metric("CLS", 0.04, "good"));
    await client.flush();

    const events = batchOf(calls[0]!.init).events;
    expect(events.map((e) => [e.name, e.type, e.attributes?.value])).toEqual([
      ["web_vitals.lcp", "metric", 1830],
      ["web_vitals.inp", "metric", 240],
      ["web_vitals.cls", "metric", 0.04],
    ]);
    expect(events[1]!.attributes).toMatchObject({
      route: "/s/cafe",
      rating: "needs-improvement",
      navigation_type: "navigate",
      test_session: "s-1",
    });
  });

  it("flushes with keepalive when the page is hidden, so INP and CLS are not lost", async () => {
    const { client, calls, callbacks, listeners, document, runtime } = setup();
    startWebVitals(client, {}, runtime);

    callbacks.CLS!(metric("CLS", 0.2, "needs-improvement"));
    document.visibilityState = "hidden";
    listeners.visibilitychange!();
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(calls[0]!.init.keepalive).toBe(true);
    expect(batchOf(calls[0]!.init).events[0]!.name).toBe("web_vitals.cls");
  });

  it("survives React StrictMode: observers once, flush listeners back after remount", async () => {
    const { client, calls, callbacks, listeners, document, runtime } = setup();
    const onLCP = vi.spyOn(runtime, "onLCP");

    // StrictMode: mount, cleanup, mount again.
    const stopFirst = startWebVitals(client, {}, runtime);
    stopFirst();
    startWebVitals(client, {}, runtime);

    expect(onLCP).toHaveBeenCalledTimes(1);
    expect(listeners.visibilitychange).toBeDefined();
    callbacks.CLS!(metric("CLS", 0.1, "good"));
    document.visibilityState = "hidden";
    listeners.visibilitychange!();
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.init.keepalive).toBe(true);
  });

  it("keeps the flush listeners until the last start is cleaned up", () => {
    const { client, listeners, runtime } = setup();
    const stopA = startWebVitals(client, {}, runtime);
    const stopB = startWebVitals(client, {}, runtime);
    stopA();
    stopA(); // a repeated cleanup is ignored
    expect(listeners.visibilitychange).toBeDefined();
    stopB();
    expect(listeners.visibilitychange).toBeUndefined();
    expect(listeners.pagehide).toBeUndefined();
  });

  it("reports the landing route, not the route at report time", async () => {
    const { client, calls, callbacks, runtime } = setup();
    startWebVitals(client, {}, runtime);
    // Client-side navigation before CLS is reported on hide.
    (runtime.location as { pathname: string }).pathname = "/s/cafe/feedback";
    callbacks.CLS!(metric("CLS", 0.3, "poor"));
    await client.flush();
    expect(batchOf(calls[0]!.init).events[0]!.attributes?.route).toBe("/s/cafe");
  });

  it("flushes once per hide even when both visibilitychange and pagehide fire", async () => {
    const { client, calls, callbacks, listeners, document, runtime } = setup();
    startWebVitals(client, {}, runtime);
    callbacks.LCP!(metric("LCP", 1500, "good"));
    document.visibilityState = "hidden";
    listeners.visibilitychange!();
    client.recordMetric("other", 1); // queued between the two events
    listeners.pagehide!();
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    // Visible again re-arms it.
    document.visibilityState = "visible";
    listeners.visibilitychange!();
    document.visibilityState = "hidden";
    listeners.visibilitychange!();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
  });

  it("keeps its state on the client, so separately bundled copies share it", () => {
    const { client, runtime } = setup();
    startWebVitals(client, {}, runtime);
    const key = Symbol.for("@agustinduelli/telemetry-client/web-vitals");
    expect((client as unknown as Record<symbol, unknown>)[key]).toMatchObject({ starts: 1 });
    expect(Object.keys(client)).not.toContain(key.toString());
  });

  it("is a no-op outside a browser", () => {
    const { client } = setup();
    expect(() => startWebVitals(client, {}, null)()).not.toThrow();
  });
});
