import { describe, it, expect, afterEach } from "bun:test";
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
