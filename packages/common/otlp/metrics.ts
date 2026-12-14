import type { Counter, Histogram } from "@opentelemetry/api";
import { OTLPMetricExporter as OTLPMetricGrpcExporter } from "@opentelemetry/exporter-metrics-otlp-grpc";
import { OTLPMetricExporter as OTLPMetricJsonExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { Resource } from "@opentelemetry/resources";
import {
	MeterProvider,
	type MetricReader,
	PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { grpcExporterOptions, type OtlpTransport } from "./grpc";
import type { TraceRunPayload } from "./types";

/**
 * Every execution process pushes its own cumulative counters. Without a
 * per-process id they share one series and overwrite each other at the backend.
 */
const INSTANCE_ID = crypto.randomUUID();

export interface OtlpMeterOptions {
	/** destination root, e.g. `http://localhost:9090/api/v1/otlp` — `/v1/metrics` is appended over http, gRPC takes it as is */
	url: string;
	headers?: Record<string, string>;
	transport?: OtlpTransport;
	serviceName: string;
	/** push period; the reader is the push mechanism, there is nothing to scrape */
	exportIntervalMillis?: number;
	/** exposed for tests, which swap in an in-memory reader */
	reader?: MetricReader;
}

/**
 * An unregistered meter provider the caller owns, mirroring
 * `createOtlpTracerProvider`.
 *
 * Push rather than pull: workers sit behind a load balancer, so scraping reaches
 * an arbitrary instance rather than a named one. Prometheus is configured here as
 * an OTLP receiver with an empty scrape config for exactly that reason.
 */
export function createOtlpMeterProvider({
	url,
	headers,
	serviceName,
	transport = {},
	exportIntervalMillis = 15_000,
	reader,
}: OtlpMeterOptions): MeterProvider {
	return new MeterProvider({
		resource: Resource.default().merge(
			new Resource({
				"service.name": serviceName,
				"service.instance.id": INSTANCE_ID,
			}),
		),
		readers: [
			reader ??
				new PeriodicExportingMetricReader({
					exporter:
						transport.protocol === "grpc"
							? new OTLPMetricGrpcExporter(grpcExporterOptions(url, headers, transport))
							: new (transport.format === "json" ? OTLPMetricJsonExporter : OTLPMetricExporter)({
									url: `${url.replace(/\/$/, "")}/v1/metrics`,
									headers: headers ?? {},
									// as for traces: Bun reports a kept-alive proto flush as timed out
									keepAlive: false,
								}),
					exportIntervalMillis,
				}),
		],
	});
}

type RouteInstruments = { requests: Counter; duration: Histogram };
type WorkflowInstruments = { executions: Counter; duration: Histogram };

/**
 * Instruments are per provider, not per run — creating them per call would
 * allocate a fresh instrument for every request and lose the aggregation.
 */
const instruments = new WeakMap<MeterProvider, RouteInstruments>();
const workflowInstrumentsMap = new WeakMap<MeterProvider, WorkflowInstruments>();

function routeInstruments(provider: MeterProvider): RouteInstruments {
	const existing = instruments.get(provider);
	if (existing) return existing;

	const meter = provider.getMeter("fluxify-route");
	const created: RouteInstruments = {
		requests: meter.createCounter("fluxify.route.requests", {
			description: "Route executions, by outcome",
		}),
		duration: meter.createHistogram("fluxify.route.duration", {
			description: "Route execution wall time",
			unit: "ms",
		}),
	};
	instruments.set(provider, created);
	return created;
}

function workflowInstruments(provider: MeterProvider): WorkflowInstruments {
	const existing = workflowInstrumentsMap.get(provider);
	if (existing) return existing;

	const meter = provider.getMeter("fluxify-workflow");
	const created: WorkflowInstruments = {
		executions: meter.createCounter("fluxify.workflow.executions", {
			description: "Workflow executions, by outcome",
		}),
		duration: meter.createHistogram("fluxify.workflow.duration", {
			description: "Workflow execution wall time",
			unit: "ms",
		}),
	};
	workflowInstrumentsMap.set(provider, created);
	return created;
}

/**
 * Derive route or workflow metrics from a run that was already recorded for tracing.
 *
 * Nothing new crosses the wire for this: the run carries every field the
 * instruments need. Note the consequence — metrics exist only for routes and workflows that
 * are traced, so the sample is biased towards whatever the user chose to trace.
 * ponytail: always-on request metrics would mean publishing on every request,
 * which inverts the "untraced route is byte-identical" guarantee; do that as its
 * own change, with its own benchmark.
 */
export function recordRun(provider: MeterProvider, run: TraceRunPayload): void {
	if (run.workflowId) {
		const { executions, duration } = workflowInstruments(provider);
		const attributes: Record<string, string | number | boolean> = {
			"fluxify.project.id": run.projectId,
			"fluxify.workflow.id": run.workflowId,
			"fluxify.outcome": run.outcome,
		};
		if (run.workflowName) attributes["fluxify.workflow.name"] = run.workflowName;
		executions.add(1, attributes);
		duration.record(run.endedAt - run.perfOrigin, attributes);
		return;
	}

	const { requests, duration } = routeInstruments(provider);
	const attributes: Record<string, string | number | boolean> = {
		"fluxify.project.id": run.projectId,
		"fluxify.route.id": run.routeId ?? "",
		"http.request.method": run.method ?? "",
		"http.route": run.path ?? "",
		"fluxify.outcome": run.outcome,
		...(run.statusCode ? { "http.response.status_code": run.statusCode } : {}),
	};
	requests.add(1, attributes);
	duration.record(run.endedAt - run.perfOrigin, attributes);
}
