import { BatchQueue, type BatchOptions, type FlushOptions } from "./batching.js";
import { generateSpanId, generateTraceId } from "./trace-id.js";

/** Configuration for `createTelemetryClient`. See `modelo-datos.md` Parte 3. */
export interface TelemetryClientConfig {
  /** URL of the telemetry service ingest endpoint (`POST /v1/traces` or `POST /ingest/events`). */
  endpoint: string;
  /**
   * Sent as either the `x-api-key` header ("api-key", contract C1 — the
   * browser ingest route, `/v1/traces`) or the `Authorization: Bearer`
   * header ("bearer" — the Convex ingest route, `/ingest/events`, which
   * validates a bearer token and never looks at `x-api-key`). Defaults to
   * "api-key" to preserve existing browser behavior; the Convex adapter
   * (`createConvexEmitter`) requires callers to pass "bearer" explicitly
   * (see `convex/index.ts`) since a Convex-issued key sent as `x-api-key`
   * is silently rejected by the server with no visible error on either
   * side (delivery failures are swallowed by design, see `sendBatch`).
   */
  apiKey: string;
  authScheme?: "api-key" | "bearer";
  /**
   * Identifies the emitting application/product as an OTel `Resource`
   * (`service.name`), not as a span attribute. Required, no default —
   * see week-9 `service_name` generalization in `technical.md` Parte A.
   */
  serviceName: string;
  environment: "production" | "staging" | "development";
  /** Default: 100 events / 5000ms, aligned to pipeline stage 7. */
  batch?: Partial<BatchOptions>;
  /**
   * Fetch implementation to use for delivery. Defaults to `globalThis.fetch`.
   * Exposed mainly for testing (mock fetch, no real network calls).
   */
  fetchImpl?: typeof fetch;
  /**
   * Logs a warning with `console.warn` when the service answers a batch
   * with a non-2xx status (a wrong API key or auth scheme, an invalid
   * event). Off by default: delivery failures never reach the caller, so
   * without this a misconfiguration is invisible on both sides.
   */
  debug?: boolean;
}

export type SpanStatus = "OK" | "ERROR";

export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  setAttribute(key: string, value: string | number | boolean): void;
  setStatus(status: SpanStatus): void;
  end(): void;
}

export type RecordEventType = "log" | "business_event";

export interface TelemetryClient {
  /**
   * `spanId` and `startedAt` (epoch ms) are for spans reported after the
   * fact by a process that did not hold the span open -- e.g. a run whose
   * identity was derived ahead of time so other spans could already point
   * at it as their parent. Leave them out for ordinary spans.
   */
  startSpan(
    name: string,
    options?: { parentSpanId?: string; traceId?: string; spanId?: string; startedAt?: number },
  ): Span;
  withSpan<T>(name: string, fn: (span: Span) => T): T;
  /**
   * `traceId`, when given, links the measurement to an existing trace
   * (e.g. a Web Vital to the page-load trace of the same page).
   */
  recordMetric(
    name: string,
    value: number,
    attributes?: Record<string, string | number>,
    traceId?: string,
  ): void;
  /**
   * `tenantId` is required for `type === "business_event"` (maps directly to
   * the `tenant_id` column of `analytics_events`, a top-level field, not
   * part of `attributes`); irrelevant/omittable for `"log"`.
   *
   * `traceId`, when given, is used as the event's `trace_id` instead of a
   * freshly generated one, so an event emitted on behalf of an existing span
   * (e.g. a Convex business event triggered by a browser span) joins that
   * span's trace. Omitted, behavior is unchanged.
   */
  recordEvent(
    type: RecordEventType,
    name: string,
    attributes?: Record<string, string | number | boolean | null>,
    tenantId?: string,
    traceId?: string,
  ): Promise<void>;
  /**
   * Sends everything queued now. Pass `{ keepalive: true }` when the page
   * is being hidden or unloaded, so the request is not cancelled with it.
   */
  flush(options?: FlushOptions): Promise<void>;
}

/** Wire-format event, matching the unified event schema from `pipeline-telemetria.md`. */
export interface WireEvent {
  source: "browser" | "convex";
  trace_id: string;
  span_id?: string;
  parent_span_id?: string | null;
  name: string;
  type: "span" | "metric" | "log" | "business_event";
  attributes?: Record<string, string | number | boolean | null>;
  duration_ms?: number;
  status?: SpanStatus;
  timestamp: number;
  environment?: string;
  tenant_id?: string;
}

/** Batch envelope POSTed to `endpoint`. `service_name` lives here, once per batch, not per event. */
export interface WireEventBatch {
  source: "browser" | "convex";
  environment: string;
  service_name: string;
  timestamp: number;
  events: WireEvent[];
}

function detectSource(): "browser" | "convex" {
  // Portable runtime check: `window` only exists in browsers. Convex's
  // V8-isolate runtime and Node both lack it, and both are non-browser
  // producers of telemetry from this client's point of view.
  return typeof window !== "undefined" ? "browser" : "convex";
}

class SpanImpl implements Span {
  readonly traceId: string;
  readonly spanId: string;
  private readonly name: string;
  private readonly parentSpanId: string | undefined;
  private readonly startedAt: number;
  private readonly attributes: Record<string, string | number | boolean> = {};
  private status: SpanStatus = "OK";
  private ended = false;
  private readonly onEnd: (event: WireEvent) => void;

  constructor(
    name: string,
    parentSpanId: string | undefined,
    traceId: string,
    onEnd: (event: WireEvent) => void,
    spanId?: string,
    startedAt?: number,
  ) {
    this.name = name;
    this.parentSpanId = parentSpanId;
    this.traceId = traceId;
    this.spanId = spanId ?? generateSpanId();
    this.startedAt = startedAt ?? Date.now();
    this.onEnd = onEnd;
  }

  setAttribute(key: string, value: string | number | boolean): void {
    this.attributes[key] = value;
  }

  setStatus(status: SpanStatus): void {
    this.status = status;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    // The telemetry service rejects the whole batch when a span has
    // duration_ms <= 0, and Date.now() has millisecond resolution, so a
    // span that starts and ends within one tick reports 1 ms instead of 0.
    const durationMs = Math.max(1, Date.now() - this.startedAt);
    this.onEnd({
      source: detectSource(),
      trace_id: this.traceId,
      span_id: this.spanId,
      parent_span_id: this.parentSpanId ?? null,
      name: this.name,
      type: "span",
      attributes: this.attributes,
      duration_ms: durationMs,
      status: this.status,
      timestamp: this.startedAt,
    });
  }
}

/**
 * Browsers cap the bodies of all keepalive requests in flight at 64 KB; the
 * margin leaves room for anything else the page sends with keepalive.
 */
const KEEPALIVE_BUDGET_BYTES = 60_000;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Splits `events` into consecutive chunks whose serialized batch fits in
 * `maxBytes`, given the size of the batch envelope without events. Each
 * event is measured once. A single event larger than the limit still gets a
 * chunk of its own.
 */
function chunkBySize(events: WireEvent[], envelopeBytes: number, maxBytes: number): WireEvent[][] {
  const chunks: WireEvent[][] = [];
  let current: WireEvent[] = [];
  let currentBytes = envelopeBytes;
  for (const event of events) {
    // +1 for the comma that separates it from the previous event.
    const eventBytes = byteLength(JSON.stringify(event)) + 1;
    if (current.length > 0 && currentBytes + eventBytes > maxBytes) {
      chunks.push(current);
      current = [];
      currentBytes = envelopeBytes;
    }
    current.push(event);
    currentBytes += eventBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Concrete factory implementing `TelemetryClient`. */
export function createTelemetryClient(config: TelemetryClientConfig): TelemetryClient {
  if (!config.serviceName) {
    throw new Error("@agustinduelli/telemetry-client: config.serviceName is required");
  }
  if (!config.endpoint) {
    throw new Error("@agustinduelli/telemetry-client: config.endpoint is required");
  }

  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error(
      "@agustinduelli/telemetry-client: no fetch implementation available; pass config.fetchImpl explicitly",
    );
  }

  const authHeader: Record<string, string> =
    config.authScheme === "bearer"
      ? { authorization: `Bearer ${config.apiKey}` }
      : { "x-api-key": config.apiKey };

  function serialize(events: WireEvent[]): string {
    const body: WireEventBatch = {
      source: detectSource(),
      environment: config.environment,
      service_name: config.serviceName,
      timestamp: Date.now(),
      events,
    };
    return JSON.stringify(body);
  }

  async function post(body: string, count: number, keepalive: boolean): Promise<void> {
    try {
      const response = await fetchImpl(config.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeader,
        },
        body,
        keepalive,
      });
      if (config.debug && response && !response.ok) {
        console.warn(
          `@agustinduelli/telemetry-client: the telemetry service rejected a batch of ${count} events with HTTP ${response.status}`,
        );
      }
    } catch (error) {
      // Telemetry delivery must never throw into the caller's control flow
      // (an observability outage must not degrade the product) — same
      // principle already fixed for the server-side pipeline in
      // `pipeline-telemetria.md` ("Resiliencia del pipeline").
      if (config.debug) {
        console.warn(
          `@agustinduelli/telemetry-client: failed to send a batch of ${count} events${keepalive ? " (keepalive)" : ""}`,
          error,
        );
      }
    }
  }

  async function sendBatch(events: WireEvent[], options: FlushOptions = {}): Promise<void> {
    if (events.length === 0) return;
    if (options.keepalive !== true) {
      await post(serialize(events), events.length, false);
      return;
    }
    // Browsers reject keepalive requests once the bodies in flight add up to
    // 64 KB, and a rejected request would lose the whole drained queue. The
    // batch is split into requests that fit a shared budget, metrics first
    // (the Web Vitals this flush exists for); whatever does not fit goes as a
    // plain request, which may not survive the page but loses nothing else.
    const ordered = [
      ...events.filter((event) => event.type === "metric"),
      ...events.filter((event) => event.type !== "metric"),
    ];
    let budget = KEEPALIVE_BUDGET_BYTES;
    const sends: Promise<void>[] = [];
    const envelopeBytes = byteLength(serialize([]));
    for (const chunk of chunkBySize(ordered, envelopeBytes, KEEPALIVE_BUDGET_BYTES)) {
      const body = serialize(chunk);
      const size = byteLength(body);
      const keepalive = size <= budget;
      if (keepalive) budget -= size;
      sends.push(post(body, chunk.length, keepalive));
    }
    await Promise.all(sends);
  }

  const queue = new BatchQueue<WireEvent>(sendBatch, config.batch);

  function startSpan(
    name: string,
    options?: { parentSpanId?: string; traceId?: string; spanId?: string; startedAt?: number },
  ): Span {
    const traceId = options?.traceId ?? generateTraceId();
    return new SpanImpl(
      name,
      options?.parentSpanId,
      traceId,
      (event) => queue.add(event),
      options?.spanId,
      options?.startedAt,
    );
  }

  function withSpan<T>(name: string, fn: (span: Span) => T): T {
    const span = startSpan(name);
    try {
      const result = fn(span);
      if (result instanceof Promise) {
        return result
          .then((value) => {
            span.end();
            return value;
          })
          .catch((error) => {
            span.setStatus("ERROR");
            span.end();
            throw error;
          }) as unknown as T;
      }
      span.end();
      return result;
    } catch (error) {
      span.setStatus("ERROR");
      span.end();
      throw error;
    }
  }

  function recordMetric(
    name: string,
    value: number,
    attributes?: Record<string, string | number>,
    traceId?: string,
  ): void {
    queue.add({
      source: detectSource(),
      trace_id: traceId ?? generateTraceId(),
      name,
      type: "metric",
      attributes: { value, ...(attributes ?? {}) },
      timestamp: Date.now(),
    });
  }

  async function recordEvent(
    type: RecordEventType,
    name: string,
    attributes?: Record<string, string | number | boolean | null>,
    tenantId?: string,
    traceId?: string,
  ): Promise<void> {
    if (type === "business_event" && !tenantId) {
      throw new Error(
        "@agustinduelli/telemetry-client: tenantId is required when recordEvent type is 'business_event'",
      );
    }
    queue.add({
      source: detectSource(),
      trace_id: traceId ?? generateTraceId(),
      name,
      type,
      attributes,
      timestamp: Date.now(),
      tenant_id: tenantId,
    });
  }

  async function flush(options?: FlushOptions): Promise<void> {
    await queue.flush(options);
  }

  return { startSpan, withSpan, recordMetric, recordEvent, flush };
}
