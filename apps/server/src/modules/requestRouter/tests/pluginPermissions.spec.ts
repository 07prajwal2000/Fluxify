import { afterAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { closeCtxIntegrations, type ModuleBlockRun } from "@fluxify/blocks";
import {
	hydrateIntegrations,
	observabilityIntegrationsCache,
} from "../../../loaders/integrationsLoader";
import { hydrateProjectSettings } from "../../../loaders/projectSettingsLoader";
import { pluginBlockRefs } from "../pluginLoader";
import { NO_PERMISSIONS, withGrantedContext } from "../pluginPermissions";

const LABEL = "plugin acme/echo@1.0.0 block acme/echo/step";
const ctx = () =>
	({
		projectId: "p",
		vars: { getConfig: (key: string) => `value of ${key}` },
		dbFactory: { getDbAdapter: () => "db adapter" },
		kvFactory: { getKvAdapter: () => "kv adapter" },
		queueFactory: { getProducer: async () => "producer" },
		integrationFactory: { create: () => "logger" },
	}) as any;

/** a block that reaches for whatever `use` names */
const reach =
	(use: (ctx: any) => unknown): ModuleBlockRun =>
	async ({ ctx }) => ({ output: await use(ctx) });
const call = (run: ModuleBlockRun, granted = NO_PERMISSIONS) =>
	withGrantedContext(run, granted, LABEL)({ params: {}, ctx: ctx() });

describe("a plugin block's ctx (#857)", () => {
	it("refuses an integration kind it was not granted, naming the block", async () => {
		await expect(call(reach((c) => c.kvFactory.getKvAdapter("kv-1")))).rejects.toThrow(
			`${LABEL} was not granted kv integrations; approve a version that asks for it`,
		);
		await expect(call(reach((c) => c.dbFactory.getDbAdapter("db-1")))).rejects.toThrow(
			"was not granted database integrations",
		);
		await expect(call(reach((c) => c.queueFactory.getProducer("q-1")))).rejects.toThrow(
			"was not granted queue integrations",
		);
	});

	it("reaches the kinds it was granted, and only those", async () => {
		const granted = { integrations: ["kv"], appconfig: false };
		expect(await call(reach((c) => c.kvFactory.getKvAdapter("kv-1")), granted)).toEqual({
			output: "kv adapter",
		});
		await expect(call(reach((c) => c.dbFactory.getDbAdapter("db-1")), granted)).rejects.toThrow(
			"database integrations",
		);
	});

	it("reads app config only when granted", async () => {
		const read = reach((c) => c.vars.getConfig("API_KEY"));
		await expect(call(read)).rejects.toThrow(`${LABEL} was not granted app config`);
		expect(await call(read, { integrations: [], appconfig: true })).toEqual({
			output: "value of API_KEY",
		});
	});

	it("never hands over the runtime's observability loggers", async () => {
		expect(await call(reach((c) => c.integrationFactory))).toEqual({ output: undefined });
	});
});

describe("a plugin block's ctx.telemetry (#1171)", () => {
	// an endpoint nothing listens on: no span is ended, so nothing is exported
	const otel = (projectId: string) => ({
		group: "observability",
		variant: "Open Telemetry",
		baseUrl: "http://127.0.0.1:9",
		encodedBasicAuth: "eDp5",
		__projectId: projectId,
	});
	observabilityIntegrationsCache["o-own"] = otel("p");
	observabilityIntegrationsCache["o-other"] = otel("other");
	observabilityIntegrationsCache["loki"] = { ...otel("p"), variant: "Loki" };
	afterAll(() => closeCtxIntegrations());

	const recording = (tracer: any) => tracer.startSpan("probe").isRecording();
	const observability = { integrations: ["observability"], appconfig: false };

	it("is a no-op with no project destination, and never throws", async () => {
		hydrateProjectSettings("p", {});
		expect(await call(reach(async (c) => recording(await c.telemetry.tracer())))).toEqual({
			output: false,
		});
	});

	it("uses the project's traces destination without a grant", async () => {
		hydrateProjectSettings("p", { "settings.telemetry.tracesConnectionId": "o-own" });
		expect(await call(reach(async (c) => recording(await c.telemetry.tracer())))).toEqual({
			output: true,
		});
	});

	it("never reaches another project's integration through the settings", async () => {
		hydrateProjectSettings("p", { "settings.telemetry.tracesConnectionId": "o-other" });
		expect(await call(reach(async (c) => recording(await c.telemetry.tracer())))).toEqual({
			output: false,
		});
	});

	it("opens a picked integration only when granted observability", async () => {
		const picked = reach(async (c) => recording(await c.telemetry.tracer("o-own")));
		await expect(call(picked)).rejects.toThrow(`${LABEL} was not granted observability integrations`);
		expect(await call(picked, observability)).toEqual({ output: true });
	});

	it("says a picked Loki cannot export traces", async () => {
		await expect(call(reach((c) => c.telemetry.tracer("loki")), observability)).rejects.toThrow(
			"integration 'loki' (Loki) cannot export traces",
		);
	});
});

describe("pluginBlockRefs", () => {
	it("is the published plugin plus the install root", () => {
		const meta = { handles: { in: ["target"], out: ["source"], body: [] }, invoke: ["sync"] };
		const permissions = { integrations: ["kv"], appconfig: false };
		const refs = pluginBlockRefs(
			{
				projectId: "p",
				name: "acme/echo",
				version: "1.0.0",
				integrity: "sha256-a",
				source: "upload",
				location: "plugins/p/acme/echo.tgz",
				approval: "approved",
				permissions,
				blocks: { "acme/echo/step": { entry: "dist/blocks/step.js", meta: meta as any } },
				publishedAt: "",
			},
			"/deps/p/plugins/acme/echo/1.0.0",
		);
		expect(refs).toEqual([
			{
				projectId: "p",
				type: "acme/echo/step",
				plugin: "acme/echo",
				version: "1.0.0",
				integrity: "sha256-a",
				entry: join("/deps/p/plugins/acme/echo/1.0.0", "dist/blocks/step.js"),
				meta: meta as any,
				permissions,
			},
		]);
	});
});

describe("an observability integration with no development value (#1194)", () => {
	const reason = "integration Langfuse has no development value";
	const granted = { integrations: ["observability"], appconfig: false };
	const hydrate = (projectId: string, reasons: Record<string, string>) =>
		hydrateIntegrations(projectId, {}, {}, reasons);
	afterAll(() => {
		hydrate("p", {});
		hydrateProjectSettings("p", {});
	});

	it("says so to the block that picked it", async () => {
		hydrate("p", { "o-nodev": reason });
		const picked = reach((c) => c.telemetry.tracer("o-nodev"));
		await expect(call(picked, granted)).rejects.toThrow(reason);
	});

	it("is still just unknown to another project", async () => {
		hydrate("p", {});
		hydrate("other", { "o-theirs": reason });
		const picked = reach((c) => c.telemetry.tracer("o-theirs"));
		await expect(call(picked, granted)).rejects.toThrow("does not exist");
		hydrate("other", {});
	});

	it("never fails telemetry that falls back on the project's destination", async () => {
		hydrate("p", { "o-nodev": reason });
		hydrateProjectSettings("p", { "settings.telemetry.tracesConnectionId": "o-nodev" });
		// the cache read logging does, and the block's default tracer
		expect(observabilityIntegrationsCache["o-nodev"]).toBeUndefined();
		const traced = reach(async (c) => typeof (await c.telemetry.tracer()).startSpan);
		expect(await call(traced)).toEqual({ output: "function" });
	});
});
