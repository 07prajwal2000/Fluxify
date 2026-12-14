import type { BlockMeta } from "@fluxify/blocks";
import type { IntegrationEntry } from "@fluxify/sdk/blocks";
import type { TriggerEntry } from "@fluxify/sdk/triggers";
import type { PluginPermissions } from "../../db/schema";

/**
 * What the compiler publishes and a worker consumes. Everything here must be
 * plain JSON — it round-trips through NATS KV.
 */

/** a route, ready to serve: how to match it, and the JS that runs it */
export type RouteArtifact = {
	routeId: string;
	projectId: string;
	projectName: string;
	method: string;
	path: string;
	bodySchema?: unknown;
	querySchema?: unknown;
	paramsSchema?: unknown;
	timeoutSeconds: number;
	/** body formats this route accepts; anything else is rejected with a 415 */
	acceptedContentTypes: string[];
	/** octet-stream handling: buffered into a Blob, or exposed as a ReadableStream */
	bodyMode: "buffer" | "stream";
	/** the integration `sse.connect` streams through (#1023); a live setting, not versioned */
	sseBrokerId?: string;
	/** spans exported to the project's OTEL destination; nothing is stored by us */
	tracingEnabled: boolean;
	/** debug recording, persisted for the portal trace viewer; expensive */
	recordExecution: boolean;
	/**
	 * Identifies the artifact's own build: the compile timestamp in development,
	 * the promoted version id in production (#739). Internal only — the portal
	 * and agents read `versionId`, never this; it travels on the run header, not
	 * per span.
	 */
	routeVersion: string;
	/**
	 * The version of the graph this artifact runs (#782): the promoted version id
	 * in production, absent in development, which runs the working copy.
	 */
	versionId?: string;
	/** compiled graph source, instantiated by the worker */
	source: string;
	/**
	 * middlewares run before and after `source` (#534), by id. Each one is its
	 * own artifact (#579), so renaming one or editing its chain rewrites one
	 * small key instead of every route that uses it.
	 */
	middlewares?: RouteMiddlewareIds;
	/**
	 * Programmable (plugin) block types the graph calls, from the compiler's
	 * `pluginBlocks`. The worker imports their code before it loads this
	 * artifact. Absent on older artifacts and on graphs that call none.
	 */
	pluginBlocks?: string[];
	compiledAt: string;
	/**
	 * A sandbox (#735) compiled as a route: `routeId` is the sandbox id. Served
	 * at `/_sandbox/<id>/*` with any method, never through the route table.
	 */
	sandbox?: true;
	/**
	 * An ephemeral run (#741): a sandbox-shaped route that lives in the bucket for
	 * one call. It records and exports nothing; the worker still builds spans so
	 * the admin's debug call can answer with the trace.
	 */
	ephemeral?: true;
};

/**
 * a workflow, ready to run: the compiled graph and the budget it runs under.
 *
 * Deliberately not a `RouteArtifact` with empty strings for method and path. A
 * worker decides what to do with an artifact by its kind, and a route-shaped
 * workflow would end up in the HTTP route table.
 */
export type WorkflowArtifact = {
	workflowId: string;
	projectId: string;
	projectName: string;
	name: string;
	timeoutSeconds: number;
	tracingEnabled: boolean;
	recordExecution: boolean;
	/** the compile timestamp, same story as `RouteArtifact.routeVersion` */
	workflowVersion: string;
	/** the version this artifact runs (#782), or absent for the working copy */
	versionId?: string;
	source: string;
	/** as on `RouteArtifact` */
	pluginBlocks?: string[];
	compiledAt: string;
	/** A sandbox (#735) compiled as a workflow: `workflowId` is the sandbox id. */
	sandbox?: true;
};

/** a route's middleware ids, per phase, in run order */
export type RouteMiddlewareIds = { before: string[]; after: string[] };

/**
 * A middleware (#579): its name and its chain of custom block names. Nothing
 * compiled — the blocks are in the worker's custom block library.
 */
export type MiddlewareArtifact = {
	id: string;
	projectId: string;
	name: string;
	blocks: string[];
	compiledAt: string;
};

/** a custom block, compiled once and shared by every route in the project */
export type CustomBlockArtifact = {
	id: string;
	name: string;
	projectId: string;
	source: string;
	/** as on `RouteArtifact` */
	pluginBlocks?: string[];
	compiledAt: string;
};

/**
 * A trigger, as a worker needs it: which workflow to start, and the batch shape
 * to pull it with.
 *
 * There is nothing compiled here — a trigger has no graph. It travels with the
 * artifacts because a worker already watches them, and because a trigger that
 * reached only some nodes would be a trigger that fires sometimes.
 */
export type TriggerArtifact = {
	triggerId: string;
	projectId: string;
	/** The one workflow this trigger starts. */
	workflowId: string;
	groupId: string;
	/** `internal` today; the connector types name their source. */
	type: string;
	/** Credentials for the source, resolved by the connector. Null for internal. */
	integrationId: string | null;
	batchSize: number;
	maxWaitMs: number;
	maxBytes: number;
	concurrency: number;
	/** Static data handed to the workflow, for sources that carry none. */
	payload?: unknown;
	/** External queues: what to read, in the connector's terms (Kafka topics, …). */
	source?: Record<string, unknown>;
	/** External queues: `auto` commits after a successful run; `manual` leaves it to the workflow. */
	commitMode?: "auto" | "manual";
	/** External queues: runs of one batch before it is given up on. */
	maxAttempts?: number;
	/** External queues: wait between those runs. */
	retryDelayMs?: number;
	/**
	 * Plugin triggers (`type` is `plugin:<kind>`) only: the kind and the plugin
	 * version that provides it. Its params are `source`, as stored; `maxAttempts`
	 * is the Attempts setting `retry` opts into.
	 */
	plugin?: PluginTriggerArtifact;
	publishedAt: string;
};

/** the plugin a plugin trigger's artifact runs, as a `PluginTriggerRef` names it on the worker */
export type PluginTriggerArtifact = {
	/** the trigger's manifest name, e.g. `acme/pg/poller` */
	kind: string;
	/** the plugin, `scope/name` */
	name: string;
	version: string;
	/** the plugin archive's hash: what the worker's installed copy must match */
	integrity: string;
	/** the manifest's `retry`: a failed run is retried by `maxAttempts` before `emit` rejects */
	retry: boolean;
};

/**
 * Everything the execution context needs that used to come from a database
 * query at worker boot: app config, resolved integration connection details and
 * project settings.
 *
 * These are plaintext database passwords and API keys. They are NOT stored in
 * KV in this form — see ProjectConfigArtifact.
 */
export type ProjectConfigPayload = {
	appConfig: Record<string, string | number | boolean>;
	dbIntegrations: Record<string, any>;
	kvIntegrations: Record<string, any>;
	observabilityIntegrations: Record<string, any>;
	aiIntegrations: Record<string, any>;
	/** absent on configs published before queue integrations existed */
	queueIntegrations?: Record<string, any>;
	/** integrations of a plugin's own groups; absent before plugin integrations existed (I4) */
	pluginIntegrations?: Record<string, any>;
	projectSettings: Record<string, string>;
	/**
	 * What this environment has no value for (#733); only ever set on the
	 * development config. A worker fails at use, naming it, instead of running
	 * on `undefined`. `integrations` maps an id to the reason.
	 * `observability` does too, for integrations only a block that picks one
	 * reports: telemetry and logging fall back without them.
	 */
	missingValues?: {
		integrations: Record<string, string>;
		appConfig: string[];
		observability?: Record<string, string>;
	};
	/**
	 * sha256 (hex) of the project's development access token (#734). Only ever
	 * set on the development config, so a production worker has nothing to match
	 * a token against and refuses every one.
	 */
	devTokenHash?: string;
};

/**
 * The config as it actually sits in KV: the payload sealed with
 * MASTER_ENCRYPTION_KEY (AES-256-GCM, the same key that protects these values
 * in Postgres). Anything with read access to the bucket — another tenant's
 * worker, an operator, a leaked NATS credential — sees ciphertext.
 *
 * Both the compiler and the worker need the key in their environment.
 */
export type ProjectConfigArtifact = {
	projectId: string;
	/** base64 AES-256-GCM of JSON.stringify(ProjectConfigPayload) */
	sealed: string;
	compiledAt: string;
};

/**
 * What the supervisor forwards to the isolated execution process. It unseals
 * the config itself, so MASTER_ENCRYPTION_KEY never enters the process that
 * runs user JS — only the resolved values it genuinely needs.
 */
export type UnsealedProjectConfig = {
	projectId: string;
	payload: ProjectConfigPayload;
	compiledAt: string;
};

/**
 * A project's npm packages as the admin resolved them (#477). Workers install
 * from `lockfile` with `--frozen-lockfile`, so no node resolves a version
 * itself; `version` names the install directory and orders updates.
 */
export type DepsArtifact = {
	projectId: string;
	version: number;
	packageJson: string;
	lockfile: string;
	updatedAt: string;
};

/**
 * An approved plugin, as a worker needs it to decide what may load (#857):
 * published only to the environments it is enabled in, deleted from the rest.
 * Each block's `entry` is relative to the plugin's install root; with that root
 * it is a `PluginBlockRef` (`pluginBlockRefs` in `requestRouter/pluginLoader`).
 */
export type PluginArtifact = {
	projectId: string;
	/** `scope/name` */
	name: string;
	version: string;
	integrity: string;
	source: "upload" | "npm" | "url" | "fs";
	location: string;
	/** always approved: nothing else is published */
	approval: "approved";
	/** what the approval granted; a block's `ctx` reaches nothing else */
	permissions: PluginPermissions;
	blocks: Record<string, { entry: string; meta: BlockMeta }>;
	/**
	 * Its integration variants (I6), as the approved manifest declares them:
	 * workers import each `entry`, the admin registers the rest as metadata.
	 * Absent on artifacts published before integrations.
	 */
	integrations?: (IntegrationEntry & { entry: string })[];
	/**
	 * Its trigger kinds (T2), as the approved manifest declares them: workers
	 * hold each `entry` as a `PluginTriggerRef`. Absent on artifacts published
	 * before triggers.
	 */
	triggers?: (TriggerEntry & { entry: string })[];
	publishedAt: string;
};

/** the message body on the compile work queue */
export type CompileRequest = {
	projectId?: string;
	/** route, custom block or middleware id, or absent for a whole-project rebuild */
	id?: string;
	reason?: string;
};
