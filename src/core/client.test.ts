import { describe, expect, it, vi } from "vitest";
import { createTelemetryClient, type WireEventBatch } from "./client.js";

function makeMockFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("createTelemetryClient", () => {
  it("throws when serviceName is missing", () => {
    expect(() =>
      createTelemetryClient({
        endpoint: "https://telemetry.example.com/ingest/events",
        apiKey: "k",
        serviceName: "",
        environment: "development",
      }),
    ).toThrow(/serviceName is required/);
  });

  it("recordEvent builds a wire-format batch with service_name at the batch level, not per-event", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });

    await client.recordEvent(
      "business_event",
      "post.created",
      { postId: "abc123" },
      "project-slug",
    );
    await client.flush();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const { url, init } = calls[0]!;
    expect(url).toBe("https://telemetry.example.com/ingest/events");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("test-key");

    const body = JSON.parse(init.body as string) as WireEventBatch;
    expect(body.service_name).toBe("featurely-web");
    expect(body.environment).toBe("production");
    expect(body.events).toHaveLength(1);

    const event = body.events[0]!;
    expect(event.type).toBe("business_event");
    expect(event.name).toBe("post.created");
    expect(event.tenant_id).toBe("project-slug");
    expect(event.attributes).toEqual({ postId: "abc123" });
    expect(event.trace_id).toMatch(/^[0-9a-f]{32}$/);
    // service_name must NOT appear on the per-event object, only on the batch envelope.
    expect(event).not.toHaveProperty("service_name");

    await client.flush();
  });

  it("recordEvent uses the caller's traceId instead of generating one when provided", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });
    const externalTraceId = "0af7651916cd43dd8448eb211c80319c";

    await client.recordEvent(
      "business_event",
      "post.created",
      { postId: "abc123" },
      "project-slug",
      externalTraceId,
    );
    await client.flush();

    const body = JSON.parse(calls[0]!.init.body as string) as WireEventBatch;
    expect(body.events[0]!.trace_id).toBe(externalTraceId);
  });

  it("recordEvent still generates a fresh traceId when none is passed", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });

    await client.recordEvent("log", "debug.a");
    await client.recordEvent("log", "debug.b");
    await client.flush();

    const body = JSON.parse(calls[0]!.init.body as string) as WireEventBatch;
    const [a, b] = body.events;
    expect(a!.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(b!.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(a!.trace_id).not.toBe(b!.trace_id);
  });

  it("reports at least 1 ms for a span that starts and ends within the same millisecond", async () => {
    // featurely-telemetry rejects the WHOLE batch (400) when any span has
    // duration_ms <= 0, and this client ignores the response, so a single
    // sub-millisecond span would silently drop every event sent with it.
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });

    client.startSpan("instant").end();
    await client.flush();

    const body = JSON.parse(calls[0]!.init.body as string) as WireEventBatch;
    expect(body.events[0]!.duration_ms).toBeGreaterThanOrEqual(1);
  });

  it("startSpan keeps an explicit spanId and start time, for spans reported after the fact", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "test-key",
      serviceName: "featurely-convex",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });
    const startedAt = Date.now() - 5_000;

    const span = client.startSpan("mirror.sync_run", {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      startedAt,
    });
    span.end();
    await client.flush();

    expect(span.spanId).toBe("b7ad6b7169203331");
    const event = (JSON.parse(calls[0]!.init.body as string) as WireEventBatch).events[0]!;
    expect(event.span_id).toBe("b7ad6b7169203331");
    expect(event.trace_id).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(event.timestamp).toBe(startedAt);
    expect(event.duration_ms).toBeGreaterThanOrEqual(5_000);
  });

  it("rejects business_event without tenantId", async () => {
    const { fetchImpl } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "development",
      fetchImpl,
    });

    await expect(client.recordEvent("business_event", "post.created", {})).rejects.toThrow(
      /tenantId is required/,
    );
  });

  it("allows a log event without tenantId", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/v1/traces",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "development",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });

    await client.recordEvent("log", "debug.message", { detail: "x" });
    await client.flush();

    const body = JSON.parse(calls[0]!.init.body as string) as WireEventBatch;
    expect(body.events[0]!.type).toBe("log");
    expect(body.events[0]!.tenant_id).toBeUndefined();
  });

  it("startSpan/end produces a span event with duration and W3C-valid ids", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/v1/traces",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "development",
      batch: { maxSize: 1, flushIntervalMs: 60_000 },
      fetchImpl,
    });

    const span = client.startSpan("user.click.createPost");
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    span.setAttribute("projectId", "p1");
    span.setStatus("OK");
    span.end();

    await Promise.resolve();
    await Promise.resolve();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse(calls[0]!.init.body as string) as WireEventBatch;
    const event = body.events[0]!;
    expect(event.type).toBe("span");
    expect(event.trace_id).toBe(span.traceId);
    expect(event.span_id).toBe(span.spanId);
    expect(event.status).toBe("OK");
    expect(typeof event.duration_ms).toBe("number");
  });

  it("sends x-api-key by default (authScheme omitted)", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/v1/traces",
      apiKey: "browser-key",
      serviceName: "featurely-web",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });

    await client.recordEvent("log", "debug.message");
    await client.flush();

    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("browser-key");
    expect(headers.authorization).toBeUndefined();
  });

  it("sends Authorization: Bearer when authScheme is 'bearer', never x-api-key", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "convex-key",
      authScheme: "bearer",
      serviceName: "featurely-convex",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });

    await client.recordEvent("business_event", "post.created", {}, "project-slug");
    await client.flush();

    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer convex-key");
    expect(headers["x-api-key"]).toBeUndefined();
  });

  it("never throws when the underlying fetch rejects", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/ingest/events",
      apiKey: "test-key",
      serviceName: "featurely-web",
      environment: "development",
      fetchImpl,
    });

    await client.recordEvent("log", "debug.message");
    await expect(client.flush()).resolves.toBeUndefined();
  });
});

describe("delivery options", () => {
  it("sends with keepalive only when the flush asks for it", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = createTelemetryClient({
      endpoint: "https://telemetry.example.com/v1/traces",
      apiKey: "k",
      serviceName: "featurely-web",
      environment: "production",
      batch: { maxSize: 100, flushIntervalMs: 60_000 },
      fetchImpl,
    });
    client.recordMetric("web_vitals.lcp", 1200, { route: "/" }, "4bf92f3577b34da6a3ce929d0e0e4736");
    await client.flush();
    client.recordMetric("web_vitals.cls", 0.01);
    await client.flush({ keepalive: true });

    expect(calls[0]!.init.keepalive).toBe(false);
    expect(calls[1]!.init.keepalive).toBe(true);
    const first = JSON.parse(calls[0]!.init.body as string) as WireEventBatch;
    expect(first.events[0]!.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  });

  it("warns on a non-2xx response only in debug mode", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rejecting = vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
    for (const debug of [false, true]) {
      const client = createTelemetryClient({
        endpoint: "https://telemetry.example.com/v1/traces",
        apiKey: "wrong",
        serviceName: "featurely-web",
        environment: "production",
        batch: { maxSize: 100, flushIntervalMs: 60_000 },
        fetchImpl: rejecting,
        debug,
      });
      client.recordMetric("m", 1);
      await client.flush();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/HTTP 401/);
    warn.mockRestore();
  });
});

describe("keepalive flush within the browser's 64 KB budget", () => {
  function clientWith(fetchImpl: typeof fetch, debug = false) {
    return createTelemetryClient({
      endpoint: "https://telemetry.example.com/v1/traces",
      apiKey: "k",
      serviceName: "featurely-web",
      environment: "production",
      batch: { maxSize: 1000, flushIntervalMs: 60_000 },
      fetchImpl,
      debug,
    });
  }

  it("splits a large batch, sends metrics first and keeps every request under the budget", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    const client = clientWith(fetchImpl);
    const padding = "x".repeat(2_000);
    for (let i = 0; i < 60; i++) {
      const span = client.startSpan(`span.${i}`);
      span.setAttribute("padding", padding);
      span.end();
    }
    client.recordMetric("web_vitals.cls", 0.05);
    await client.flush({ keepalive: true });

    expect(calls.length).toBeGreaterThan(1);
    const sizes = calls.map((c) => new TextEncoder().encode(c.init.body as string).length);
    const keepaliveBytes = calls
      .filter((c) => c.init.keepalive === true)
      .reduce((sum, c) => sum + new TextEncoder().encode(c.init.body as string).length, 0);
    expect(keepaliveBytes).toBeLessThanOrEqual(60_000);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(60_000);
    // The Web Vital goes in the first request, with keepalive.
    const first = JSON.parse(calls[0]!.init.body as string) as WireEventBatch;
    expect(first.events[0]!.name).toBe("web_vitals.cls");
    expect(calls[0]!.init.keepalive).toBe(true);
    // Nothing is dropped: overflow goes as plain requests.
    const total = calls.reduce(
      (n, c) => n + (JSON.parse(c.init.body as string) as WireEventBatch).events.length,
      0,
    );
    expect(total).toBe(61);
    expect(calls.some((c) => c.init.keepalive === false)).toBe(true);
  });

  it("warns on a network or keepalive failure in debug mode", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const client = clientWith(failing, true);
    client.recordMetric("m", 1);
    await client.flush({ keepalive: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/failed to send a batch of 1 events \(keepalive\)/);
    warn.mockRestore();
  });
});
