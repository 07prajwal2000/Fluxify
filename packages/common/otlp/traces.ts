import { createHash } from "node:crypto";
import {
	type Attributes,
	type Context,
	ROOT_CONTEXT,
	type Span,
	SpanKind,
	SpanStatusCode,
	TraceFlags,
	type TracerProvider,
	trace,
} from "@opentelemetry/api";
import { OTLPTraceExporter as OTLPTraceGrpcExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
// http/JSON, not the proto exporter: under Bun the proto transport's keep-alive
// handling reports every flush as "Request timed out" (the quirk
// `tracing/instrumentation.ts` swallows). The JSON transport is the one the
// metrics exporter uses, and it round-trips against a live collector.
// protobuf, not JSON: OTLP/HTTP's default, and the only format some receivers (Phoenix) take
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { Resource } from "@opentelemetry/resources";
import {
	BasicTracerProvider,
	BatchSpanProcessor,
	type IdGenerator,
	type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { grpcExporterOptions, type OtlpTransport } from "./grpc";
import type { TraceRunPayload, TraceSpanRecord } from "./types";

/* ------------------------------------------------------------ identifiers */

const hash = (value: string, length: number) =>
	createHash("sha256").update(value).digest("hex").slice(0, length);

/** A run is addressable from its id alone — the portal viewer wants this. */
export const traceIdFor = (runId: string) => hash(runId, 32);
export const spanIdFor = (runId: string, seq: number | "run") => hash(`${runId}:${seq}`, 16);

/**
 * Ids are derived from `runId`/`seq` rather than random so that re-exporting a
 * redelivered run lands on the same trace instead of creating a second one, and
 * so a detached async run can point a link at its parent without knowing
 * anything about how that parent was exported.
 *
 * The SDK's `IdGenerator` takes no arguments (`Tracer.js` calls it per span), so
 * the ids for the next span are staged here immediately before `startSpan`. Safe
 * because an export walks one run synchronously; nothing awaits mid-walk.
 */
const staged = { traceId: "", spanId: "" };

const idGenerator: IdGenerator = {
	generateTraceId: () => staged.traceId,
	generateSpanId: () => staged.spanId,
};

/* -------------------------------------------------------------- provider */

export interface OtlpTracerOptions {
	/** destination root, e.g. `http://localhost:4318` — `/v1/traces` is appended over http, gRPC takes it as is */
	url: string;
	headers?: Record<string, string>;
	transport?: OtlpTransport;
	serviceName: string;
	/** exposed for tests, which swap in an in-memory processor */
	processor?: SpanProcessor;
	/**
	 * The SDK's own random ids, for a provider whose spans start whenever its
	 * caller likes (a plugin's tracer, #1171). Off, ids are the ones `exportRun`
	 * stages, which only a provider used by `exportRun` alone may take.
	 */
	randomIds?: boolean;
}

/**
 * An unregistered provider the caller owns. Deliberately not
 * `NodeTracerProvider`: that pulls `@opentelemetry/instrumentation`, which
 * eagerly loads `node:v8` and breaks every `@fluxify/common` importer under Bun.
 *
 * Nothing here registers globally or installs a process hook — one process holds
 * many of these, one per destination, and shuts them down independently.
 */
export function createOtlpTracerProvider({
	url,
	headers,
	serviceName,
	transport = {},
	processor,
	randomIds,
}: OtlpTracerOptions): BasicTracerProvider {
	return new BasicTracerProvider({
		...(randomIds ? {} : { idGenerator }),
		// a second net under the recorder's own per-span cap
		spanLimits: { attributeValueLengthLimit: 8192 },
		resource: Resource.default().merge(new Resource({ "service.name": serviceName })),
		spanProcessors: [
			processor ??
				new BatchSpanProcessor(
					transport.protocol === "grpc"
						? new OTLPTraceGrpcExporter(grpcExporterOptions(url, headers, transport))
						: new OTLPTraceExporter({
								url: `${url.replace(/\/$/, "")}/v1/traces`,
								headers: headers ?? {},
								keepAlive: false,
							}),
				),
		],
	});
}

/* ---------------------------------------------------------------- export */

function safeStringify(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** monotonic reading -> epoch millis, which `TimeInput` accepts as a number */
const wallClock = (run: TraceRunPayload, reading: number) =>
	run.startedAtWallMs + (reading - run.perfOrigin);

function spanAttributes(span: TraceSpanRecord) {
	const attributes: Attributes = {
		// the block's own first, so they can never shadow Fluxify's
		...span.metadata?.attributes,
		"fluxify.block.id": span.blockId,
		"fluxify.block.type": span.blockType,
		"fluxify.seq": span.seq,
	};
	if (span.blockName) attributes["fluxify.block.name"] = span.blockName;
	if (span.middleware) {
		attributes["fluxify.middleware.id"] = span.middleware.id;
		attributes["fluxify.middleware.name"] = span.middleware.name;
		attributes["fluxify.middleware.phase"] = span.middleware.phase;
		attributes["fluxify.middleware.position"] = span.middleware.position;
		attributes["fluxify.middleware.blocks"] = span.middleware.blocks;
	}
	if (span.customBlockId) attributes["fluxify.custom_block.id"] = span.customBlockId;
	if (span.branch) attributes["fluxify.branch"] = span.branch;
	if (span.truncated) attributes["fluxify.truncated"] = true;
	if (span.input !== undefined) attributes["fluxify.input"] = safeStringify(span.input);
	if (span.output !== undefined) attributes["fluxify.output"] = safeStringify(span.output);
	return attributes;
}

function finish(span: Span, outcome: string, error: string | undefined, at: number) {
	if (outcome === "failure") {
		// `error` crossed the wire as a string; rebuild so the exception event
		// carries a type and message rather than being dropped entirely.
		if (error) span.recordException(new Error(error));
		span.setStatus({ code: SpanStatusCode.ERROR, message: error });
	} else if (outcome === "cancelled") {
		// a stop is the user's choice, not a fault: leave the status unset, never ERROR
		span.setAttribute("fluxify.cancelled", true);
	} else {
		span.setStatus({ code: SpanStatusCode.OK });
	}
	span.end(at);
}

/**
 * Translate one recorded run into OTEL spans on `provider`.
 *
 * Returns after the spans are handed to the processor, not after they reach the
 * network — the caller acks on that, and waiting for a slow destination would
 * stall the consumer behind it.
 */
export function exportRun(
	/** a plugin's tracer ignores the staged ids and draws its own */
	provider: TracerProvider,
	run: TraceRunPayload,
): void {
	const isWorkflow = Boolean(run.workflowId);
	const tracer = provider.getTracer(isWorkflow ? "fluxify-workflow" : "fluxify-route");

	staged.traceId = traceIdFor(run.runId);
	staged.spanId = spanIdFor(run.runId, "run");

	// A detached run outlives the request that started it, so it cannot nest.
	// It is its own root, linked back to the span that dispatched it.
	const links = run.parentRunId
		? [
				{
					context: {
						traceId: traceIdFor(run.parentRunId),
						spanId: spanIdFor(run.parentRunId, run.parentSeq ?? "run"),
						traceFlags: TraceFlags.SAMPLED,
					},
				},
			]
		: undefined;

	const rootAttributes: Record<string, string | number | boolean> = {
		"fluxify.run.id": run.runId,
		"fluxify.project.id": run.projectId,
	};
	if (run.routeId) {
		rootAttributes["fluxify.route.id"] = run.routeId;
		if (run.routeVersion) rootAttributes["fluxify.route.version"] = run.routeVersion;
		if (run.method) rootAttributes["http.request.method"] = run.method;
		if (run.path) rootAttributes["http.route"] = run.path;
	}
	if (run.workflowId) {
		rootAttributes["fluxify.workflow.id"] = run.workflowId;
		if (run.workflowVersion) rootAttributes["fluxify.workflow.version"] = run.workflowVersion;
		if (run.workflowName) rootAttributes["fluxify.workflow.name"] = run.workflowName;
	}
	if (run.sandboxId) rootAttributes["fluxify.sandbox.id"] = run.sandboxId;
	if (run.statusCode) rootAttributes["http.response.status_code"] = run.statusCode;
	if (run.truncated) rootAttributes["fluxify.truncated"] = true;
	if (run.droppedSpans) rootAttributes["fluxify.dropped_spans"] = run.droppedSpans;
	if (run.parentRunId) rootAttributes["fluxify.parent_run.id"] = run.parentRunId;

	const rootSpanName = isWorkflow
		? `workflow: ${run.workflowName || "unnamed"}`
		: `${run.method} ${run.path}`;
	const rootSpanKind = isWorkflow ? SpanKind.CONSUMER : SpanKind.SERVER;

	const root = tracer.startSpan(
		rootSpanName,
		{
			kind: rootSpanKind,
			startTime: wallClock(run, run.perfOrigin),
			attributes: rootAttributes,
			links,
			root: true,
		},
		ROOT_CONTEXT,
	);

	const rootContext = trace.setSpan(ROOT_CONTEXT, root);
	const contexts = new Map<number, Context>();

	// Ordered by start, not by `seq`: spans are recorded on completion, so a
	// custom block's children are recorded before the block that invoked them.
	// A parent always *starts* first, which makes this the ordering that
	// guarantees a parent context exists when its children are built.
	const ordered = [...run.spans].sort((a, b) => a.startedAt - b.startedAt || a.seq - b.seq);

	// R5 nesting, both resolved against spans that started earlier: a `ctx.span`
	// child by its parent's unique id, a body-chain span by its owner block's
	// latest span (a block in a loop has one per iteration)
	const ctxSpans = new Map(
		run.spans.filter((s) => s.blockType === "span").map((s) => [s.blockId, s.seq]),
	);
	const latestOfBlock = new Map<string, number>();

	for (const record of ordered) {
		const { owner, parent: ctxParent } = record.metadata ?? {};
		const parentSeq =
			(ctxParent === undefined ? undefined : ctxSpans.get(ctxParent)) ??
			(owner === undefined ? undefined : latestOfBlock.get(owner)) ??
			record.parentSeq;
		const parent = (parentSeq !== undefined ? contexts.get(parentSeq) : undefined) ?? rootContext;
		latestOfBlock.set(record.blockId, record.seq);

		staged.traceId = traceIdFor(run.runId);
		staged.spanId = spanIdFor(run.runId, record.seq);

		const span = tracer.startSpan(
			record.blockName ? `${record.blockType}: ${record.blockName}` : record.blockType,
			{
				startTime: wallClock(run, record.startedAt),
				attributes: spanAttributes(record),
			},
			parent,
		);
		contexts.set(record.seq, trace.setSpan(parent, span));
		finish(span, record.outcome, record.error, wallClock(run, record.endedAt));
	}

	finish(root, run.outcome, undefined, wallClock(run, run.endedAt));
}
