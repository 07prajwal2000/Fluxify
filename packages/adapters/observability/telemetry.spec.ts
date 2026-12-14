import { afterAll, describe, expect, it } from "bun:test";
import { OpenTelemetryLogs } from "./openTelemetryLogs";

/** an OTLP/http receiver on a free port: what each export posted, by path */
const received: { path: string; headers: Headers; body: string }[] = [];
const server = Bun.serve({
	port: 0,
	async fetch(req) {
		received.push({ path: new URL(req.url).pathname, headers: req.headers, body: await req.text() });
		return new Response("{}", { headers: { "Content-Type": "application/json" } });
	},
});
afterAll(() => server.stop(true));

const adapter = () =>
	new OpenTelemetryLogs({
		baseUrl: `http://localhost:${server.port}/`,
		encodedBasicAuth: "dXNlcjpwYXNz",
		headers: { "x-tenant": "acme" },
		projectId: "",
		routeId: "",
		// what a cached config carries, the owner the worker checked
		__projectId: "p1",
	} as never);

describe("OpenTelemetryLogs tracer and meter (#1171)", () => {
	it("exports a plugin's spans to /v1/traces with auth, its headers and the project stream", async () => {
		received.length = 0;
		const otel = adapter();
		otel.tracer().startSpan("agent", { attributes: { "gen_ai.request.model": "m1" } }).end();
		await otel.disconnect();
		const traces = received.find((r) => r.path === "/v1/traces")!;
		expect(traces.headers.get("authorization")).toBe("Basic dXNlcjpwYXNz");
		expect(traces.headers.get("x-tenant")).toBe("acme");
		expect(traces.headers.get("stream-name")).toBe("traces_p1");
		// protobuf, which carries strings as they are
		expect(traces.headers.get("content-type")).toBe("application/x-protobuf");
		expect(traces.body).toContain("agent");
		expect(traces.body).toContain("gen_ai.request.model");
	});

	it("pushes a plugin's metrics to /v1/metrics on close", async () => {
		received.length = 0;
		const otel = adapter();
		otel.meter("acme/agents").createCounter("agent.tokens").add(7);
		await otel.disconnect();
		const metrics = received.find((r) => r.path === "/v1/metrics")!;
		expect(metrics.body).toContain("agent.tokens");
		expect(metrics.headers.get("stream-name")).toBeNull();
	});

	it("hands out one provider per adapter, and a fresh one after close", async () => {
		const otel = adapter();
		const first = otel.tracer();
		expect(otel.tracer()).toBeDefined();
		await otel.disconnect();
		expect(otel.tracer()).not.toBe(first);
		await otel.disconnect();
	});
});
