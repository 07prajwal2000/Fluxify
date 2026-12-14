// Telemetry signals an integration has on (#1196), against a real Postgres: a
// destination must take its signal, and turning off a signal the project still
// sends to is refused, naming where. The SQL (a jsonb text search, a settings
// lookup) is what a fake db cannot show.
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { docker, pullImage, startContainerWithRandomPort } from "@fluxify/adapters/containerTestHelpers";
import { SQL } from "bun";
import type Docker from "dockerode";
import { drizzle } from "drizzle-orm/bun-sql";

const PG = { image: "postgres:16-alpine", name: "fluxify-signal-usage-pg-test" };
let container: Docker.Container | undefined;
let sql: SQL;
let db: ReturnType<typeof drizzle>;
let testConnectionFn: typeof import("../../../projects/settings/keys/upsert/connection").testConnectionFn;
let usage: typeof import("../signalUsage");

const TRACES = "settings.telemetry.tracesConnectionId";
const METRICS = "settings.telemetry.metricsConnectionId";
const json = (value: unknown) => JSON.stringify(value);

beforeAll(async () => {
	await docker.getContainer(PG.name).remove({ force: true }).catch(() => {});
	await pullImage(PG.image);
	const started = await startContainerWithRandomPort((host) =>
		docker.createContainer({
			Image: PG.image,
			name: PG.name,
			Env: ["POSTGRES_PASSWORD=postgres"],
			HostConfig: { PortBindings: { "5432/tcp": [{ HostPort: String(host) }] } },
			ExposedPorts: { "5432/tcp": {} },
		}),
	);
	container = started.container;
	const url = `postgres://postgres:postgres@127.0.0.1:${started.port}/postgres`;
	for (let i = 0; ; i++) {
		const probe = new SQL(url, { max: 1 });
		try {
			await probe`SELECT 1`;
			break;
		} catch (error) {
			if (i >= 90) throw error;
			await Bun.sleep(500);
		} finally {
			await probe.close().catch(() => {});
		}
	}
	const { migrateDB } = await import("../../../../../db/migration");
	await migrateDB(url);
	sql = new SQL(url);
	db = drizzle({ client: sql });
	mock.module("../../../../../db", () => ({ db }));

	// a plugin's Agent block, with a param that takes a traces destination
	const compile = await import("../../../../../modules/plugins/compile");
	spyOn(compile, "canvasPluginEntries").mockResolvedValue({
		"acme/agents/run": {
			label: "Agent",
			params: { tracing: { type: "integration", kind: "observability", tags: ["traces"] } },
		},
	} as never);

	testConnectionFn = (await import("../../../projects/settings/keys/upsert/connection")).testConnectionFn;
	usage = await import("../signalUsage");
}, 240_000);

afterAll(async () => {
	await sql?.close().catch(() => {});
	await container?.remove({ force: true }).catch(() => {});
});

/** a project with one OTel integration; `signals` left out is all three */
async function project(signals?: string[]) {
	const id = Bun.randomUUIDv7();
	await sql`INSERT INTO projects (id, name, slug) VALUES (${id}, ${id}, ${id})`;
	const otel = crypto.randomUUID();
	const config = { baseUrl: "http://collector.test", credentials: "", ...(signals ? { signals } : {}) };
	await sql`INSERT INTO integrations (id, name, "group", variant, config, project_id)
		VALUES (${otel}, 'phoenix', 'observability', 'Open Telemetry', ${json(config)}::text::jsonb, ${id})`;
	return { id, otel };
}

const setting = (projectId: string, key: string, value: string) =>
	sql`INSERT INTO project_settings (id, project_id, key, value) VALUES (${crypto.randomUUID()}, ${projectId}, ${key}, ${value})`;

const refusal = (projectId: string, otel: string, signals: string[]) =>
	db
		.transaction((tx) =>
			usage.assertSignalsInUse(projectId, otel, [{ baseUrl: "http://collector.test", signals }], tx),
		)
		.then(
			() => undefined,
			(error: Error) => error.message,
		);

describe("a telemetry destination takes its signal", () => {
	it("refuses an integration with that signal off", async () => {
		const p = await project(["traces"]);
		expect(await testConnectionFn(TRACES, p.otel, p.id)).toEqual({ success: true, message: "" });
		expect(await testConnectionFn(METRICS, p.otel, p.id)).toEqual({
			success: false,
			message: "'phoenix' does not take metrics",
		});
	});

	it("takes every signal when none is set", async () => {
		const p = await project();
		expect((await testConnectionFn(METRICS, p.otel, p.id)).success).toBe(true);
	});

	it("refuses another project's integration", async () => {
		const p = await project();
		const other = await project();
		expect((await testConnectionFn(TRACES, other.otel, p.id)).success).toBe(false);
	});
});

describe("turning off a signal in use", () => {
	it("is refused while a project setting sends that signal there", async () => {
		const p = await project();
		await setting(p.id, METRICS, p.otel);
		expect(await refusal(p.id, p.otel, ["logs", "traces"])).toContain(
			"metrics: the project's metrics destination",
		);
		// metrics stays on: nothing in use goes off
		expect(await refusal(p.id, p.otel, ["metrics"])).toBeUndefined();
	});

	it("is refused while a plugin block picks it for that signal", async () => {
		const p = await project();
		const route = `r${crypto.randomUUID().slice(0, 8)}`;
		await sql`INSERT INTO routes (id, project_id, name, path, method) VALUES (${route}, ${p.id}, 'chat', '/chat', 'POST')`;
		await sql`INSERT INTO blocks (id, key, type, data, route_id)
			VALUES (${crypto.randomUUID()}, 'run_1', 'acme/agents/run', ${json({ tracing: p.otel })}::text::jsonb, ${route})`;
		expect(await refusal(p.id, p.otel, ["logs"])).toContain('traces: Agent in route "chat"');
		expect(await refusal(p.id, p.otel, ["traces"])).toBeUndefined();
	});

	it("ignores another integration's uses", async () => {
		const p = await project();
		await setting(p.id, TRACES, crypto.randomUUID());
		expect(await refusal(p.id, p.otel, ["logs"])).toBeUndefined();
	});
});
