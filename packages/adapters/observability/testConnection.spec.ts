import { describe, it, expect, afterEach } from "bun:test";
import { OBSERVABILITY_OPS } from "../integrations/ops/observability";
import { OpenTelemetryLogs } from "./openTelemetryLogs";

const config = {
	baseUrl: "http://collector.test/api/default/",
	credentials: { username: "root@example.com", password: "pw" },
	headers: { "X-Tenant": "acme" },
};

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function captureFetch(ok: boolean) {
	const calls: { url: string; init: RequestInit }[] = [];
	globalThis.fetch = ((url: string, init: RequestInit) => {
		calls.push({ url, init });
		return Promise.resolve({ ok } as Response);
	}) as unknown as typeof fetch;
	return calls;
}

describe("OpenTelemetryLogs.TestConnection", () => {
	it("probes the endpoint of the signal it was asked about", async () => {
		const calls = captureFetch(true);
		expect(
			await OpenTelemetryLogs.TestConnection(config, new Map(), "traces"),
		).toBe(true);
		// the trailing slash on baseUrl must not produce a double slash
		expect(calls[0]!.url).toBe("http://collector.test/api/default/v1/traces");
		expect(calls[0]!.init.body).toBe("");
		expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe(
			"application/x-protobuf",
		);
	});

	it("defaults to logs", async () => {
		const calls = captureFetch(true);
		await OpenTelemetryLogs.TestConnection(config, new Map());
		expect(calls[0]!.url).toBe("http://collector.test/api/default/v1/logs");
	});

	it("sends auth and the custom headers", async () => {
		const calls = captureFetch(true);
		await OpenTelemetryLogs.TestConnection(config, new Map(), "metrics");
		const headers = calls[0]!.init.headers as Record<string, string>;
		expect(headers.Authorization).toBe(`Basic ${btoa("root@example.com:pw")}`);
		expect(headers["X-Tenant"]).toBe("acme");
	});

	it("fails on a non-2xx answer", async () => {
		captureFetch(false);
		expect(await OpenTelemetryLogs.TestConnection(config, new Map())).toBe(
			false,
		);
	});

	it("probes over gRPC instead of http when configured for it", async () => {
		const calls = captureFetch(true);
		const grpc = { ...config, baseUrl: "http://127.0.0.1:1", protocol: "grpc" as const, tlsMode: "none" as const };
		expect(await OpenTelemetryLogs.TestConnection(grpc, new Map(), "traces")).toBe(false);
		expect(calls).toHaveLength(0);
	});

	it("fails when the endpoint is unreachable", async () => {
		globalThis.fetch = (() =>
			Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
		expect(await OpenTelemetryLogs.TestConnection(config, new Map())).toBe(
			false,
		);
	});
});

describe("an OpenTelemetry integration with no auth (#1194)", () => {
	const open = { baseUrl: "http://localhost:6006", credentials: { username: "", password: "" } };

	it("resolves, and is probed with no Authorization header", async () => {
		expect(OpenTelemetryLogs.ExtractConnectionInfo(open, new Map())).not.toBeNull();
		expect(OpenTelemetryLogs.ExtractConnectionInfo({ ...open, credentials: "" }, new Map())).not.toBeNull();
		const calls = captureFetch(true);
		expect(await OpenTelemetryLogs.TestConnection(open, new Map(), "traces")).toBe(true);
		expect(calls[0]!.init.headers).not.toHaveProperty("Authorization");
	});

	it("still refuses a cfg: credential with no value", () => {
		const broken = { ...open, credentials: { username: "cfg:MISSING", password: "" } };
		expect(OpenTelemetryLogs.ExtractConnectionInfo(broken, new Map())).toBeNull();
	});
});

describe("signals and format (#1195)", () => {
	const test = (cfg: object, signal?: string) =>
		OBSERVABILITY_OPS["observability/Open Telemetry"].test(cfg, {
			appConfig: new Map(),
			options: { signal },
		} as any);

	it("posts an empty JSON batch when the format is json", async () => {
		const calls = captureFetch(true);
		await OpenTelemetryLogs.TestConnection({ ...config, format: "json" }, new Map(), "traces");
		expect(calls[0]!.init.body).toBe('{"resourceSpans":[]}');
		expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
	});

	it("probes every signal that is on, and only those", async () => {
		const calls = captureFetch(true);
		expect((await test({ ...config, signals: ["logs", "traces"] })).success).toBe(true);
		expect(calls.map((c) => c.url.split("/v1/")[1]).sort()).toEqual(["logs", "traces"]);
	});

	it("probes all three when none are set", async () => {
		const calls = captureFetch(true);
		await test(config);
		expect(calls).toHaveLength(3);
	});

	it("refuses a signal that is turned off", async () => {
		const calls = captureFetch(true);
		expect(await test({ ...config, signals: ["traces"] }, "metrics")).toEqual({
			success: false,
			error: "This integration has metrics turned off",
		});
		expect(calls).toHaveLength(0);
	});

	it("names the signals that failed", async () => {
		captureFetch(false);
		expect((await test({ ...config, signals: ["metrics"] })).error).toBe(
			"Failed to send metrics to the OpenTelemetry endpoint",
		);
	});

	it("rejects a config with every signal off", async () => {
		expect((await test({ ...config, signals: [] })).success).toBe(false);
	});
});
