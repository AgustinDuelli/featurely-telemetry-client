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

  it("registers once per client and stops flushing after cleanup", () => {
    const { client, callbacks, listeners, runtime } = setup();
    const onLCP = vi.spyOn(runtime, "onLCP");
    const stop = startWebVitals(client, {}, runtime);
    startWebVitals(client, {}, runtime);
    expect(onLCP).toHaveBeenCalledTimes(1);
    expect(callbacks.LCP).toBeDefined();

    stop();
    expect(listeners.visibilitychange).toBeUndefined();
    expect(listeners.pagehide).toBeUndefined();
  });

  it("is a no-op outside a browser", () => {
    const { client } = setup();
    expect(() => startWebVitals(client, {}, null)()).not.toThrow();
  });
});
