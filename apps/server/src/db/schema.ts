import { NODE_REASONS, NODE_STATES, NODE_TYPES } from "@fluxify/common/orchestrator";
import type { TraceRunMetadata, TraceSpanMetadata, TraceSpanRecord } from "@fluxify/common/otlp";
import { generateID } from "@fluxify/lib";
import type { FluxifyManifest } from "@fluxify/sdk/blocks";
import { relations, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
	boolean,
	check,
	index,
	integer,
	pgEnum,
	pgTable,
	primaryKey,
	serial,
	text,
	timestamp,
	uniqueIndex,
	uuid,
	varchar,
} from "drizzle-orm/pg-core";
import { createSelectSchema } from "drizzle-zod";
import z from "zod";
import { CUSTOM_BLOCK_USAGES, type CustomBlockUsage } from "../lib/customBlockUsage";
import type { ClaimMetadata } from "../modules/orchestrator/claimMetadata";
import type { DebugError } from "../modules/requestRouter/debugError";
import { systemUsers } from "./auth-schema";
import { jsonb } from "./jsonbColumn";

/**
 * How many blocks of each key prefix this canvas has ever created, e.g.
 * `{ "response": 2 }`. A block's key takes the next number, so deleting a block
 * never frees its key: a key an agent read earlier can never name a new block.
 */
const blockKeyCounters = () =>
	jsonb("block_key_counters").$type<Record<string, number>>().default({}).notNull();

/**
 * Development's observability switches (#736); the unprefixed pair is
 * production's. Settings, not definition: live and never versioned (#738).
 * Development records by default, production does not.
 */
const devObservability = () => ({
	devTracingEnabled: boolean("dev_tracing_enabled").default(false).notNull(),
	devRecordExecution: boolean("dev_record_execution").default(true).notNull(),
});

/**
 * Where a route's or workflow's working copy stands against its versions (#738):
 * `committedRevision` is the `canvasRevision` the last commit or checkout left it
 * at (null before the first), and `headVersionId` the version it came from, which
 * the next commit takes as its parent. Only commit and checkout move them.
 */
const versionHead = () => ({
	committedRevision: integer("committed_revision"),
	headVersionId: uuid("head_version_id").references((): AnyPgColumn => canvasVersionsEntity.id, {
		onDelete: "set null",
	}),
	/**
	 * The version production serves (#739). Null means nothing is served in
	 * production, whatever `active` says. Only a promote or rollback moves it.
	 */
	prodVersionId: uuid("prod_version_id").references((): AnyPgColumn => canvasVersionsEntity.id, {
		onDelete: "set null",
	}),
});

/**
 * The two owners a version or a deployment can have besides a route or a
 * workflow (#740). Deleting the block or middleware takes its history with it.
 */
const blockOwners = () => ({
	customBlockId: varchar("custom_block_id", { length: 50 }).references(
		(): AnyPgColumn => customBlocksListEntity.id,
		{ onDelete: "cascade" },
	),
	middlewareId: varchar("middleware_id", { length: 50 }).references(
		(): AnyPgColumn => middlewaresEntity.id,
		{ onDelete: "cascade" },
	),
});

/**
 * A version or a deployment has exactly one owner, and `kind` names it. The
 * check keeps the two in step, so a row can never point at the wrong table.
 */
const oneOwner = (table: {
	kind: AnyPgColumn;
	routeId: AnyPgColumn;
	workflowId: AnyPgColumn;
	customBlockId: AnyPgColumn;
	middlewareId: AnyPgColumn;
}) => sql`(${table.kind} = 'route' and ${table.routeId} is not null and ${table.workflowId} is null and ${table.customBlockId} is null and ${table.middlewareId} is null)
	or (${table.kind} = 'workflow' and ${table.workflowId} is not null and ${table.routeId} is null and ${table.customBlockId} is null and ${table.middlewareId} is null)
	or (${table.kind} = 'custom_block' and ${table.customBlockId} is not null and ${table.routeId} is null and ${table.workflowId} is null and ${table.middlewareId} is null)
	or (${table.kind} = 'middleware' and ${table.middlewareId} is not null and ${table.routeId} is null and ${table.workflowId} is null and ${table.customBlockId} is null)`;

/* ============================================================================
 * 1. GENERAL ENUMS & TYPES
 * ============================================================================ */

export enum HttpMethod {
	GET = "GET",
	POST = "POST",
	PUT = "PUT",
	DELETE = "DELETE",
}

/* ============================================================================
 * 2. PROJECT MANAGEMENT & CORE DOMAIN
 * ============================================================================ */

export const projectsEntity = pgTable(
	"projects",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		name: varchar({ length: 50 }),
		/** Set at creation, never changed: a NodeClaim manifest names the project by it (#456). */
		slug: varchar({ length: 50 }).notNull(),
		description: text(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		hidden: boolean().default(false),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_projects_id").on(table.id),
		index("idx_projects_name").on(table.name),
		uniqueIndex("uq_projects_slug").on(table.slug),
		index("idx_projects_updated_at").on(table.updatedAt),
	],
);

export const projectSettingsEntity = pgTable(
	"project_settings",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		projectId: varchar("project_id", { length: 50 }).references(() => projectsEntity.id, {
			onDelete: "cascade",
		}),
		key: varchar({ length: 50 }).notNull(),
		value: text().notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_project_settings_project_id").on(table.projectId),
		index("idx_project_settings_key").on(table.key),
		// A subdomain is how a request finds its project (#340), so two projects
		// can never hold the same one. Enforced here, not in the upsert, so two
		// saves racing each other cannot both win.
		uniqueIndex("uq_project_settings_subdomain")
			.on(table.value)
			// "" is how a cleared subdomain is stored, and many projects have none
			.where(sql`${table.key} = 'settings.routing.subdomain' and ${table.value} <> ''`),
	],
);

/**
 * The project's development access token (#734), one row per project.
 *
 * A table of its own, not a `project_settings` key: every reader of that table
 * builds a map of the whole project (the settings cache, the config payload, the
 * get-all endpoint), so a secret in it would leak the day one of them forgot a
 * filter. Nothing else selects from here.
 */
export const projectDevTokensEntity = pgTable("project_dev_tokens", {
	projectId: varchar("project_id", { length: 50 })
		.primaryKey()
		.references(() => projectsEntity.id, { onDelete: "cascade" }),
	/** Sealed with EncryptionService, not hashed: a creator must be able to copy it. */
	token: text().notNull(),
	createdAt: timestamp("created_at").defaultNow().notNull(),
	updatedAt: timestamp("updated_at")
		.defaultNow()
		.notNull()
		.$onUpdate(() => new Date()),
});

/* ============================================================================
 * 3. ACCESS CONTROL & PERMISSIONS
 * ============================================================================ */

export const accessControlRoleEnum = pgEnum("access_control_roles", [
	"viewer", // Can view routes, but not configs/integrations
	"creator", //can CRUD routes, and CRU access to appconfigs and integrations, but No delete, View access to project settings
	"project_admin", // All Access for that project, assign/revoke users to projects, edit project configs
	"system_admin", // Access to everything in the system (create users as well)
]);

const accessControlRoleEnumSchema = createSelectSchema(accessControlRoleEnum);
export type AccessControlRole = z.infer<typeof accessControlRoleEnumSchema>;
export type AuthACL = {
	projectId: string;
	role: AccessControlRole;
};

export const accessControlEntity = pgTable(
	"access_control",
	{
		id: serial().primaryKey(),
		userId: varchar("user_id", { length: 50 }).references(() => systemUsers.id, {
			onDelete: "cascade",
		}),
		projectId: varchar("project_id", { length: 50 }).references(() => projectsEntity.id, {
			onDelete: "cascade",
		}),
		role: accessControlRoleEnum("role"),
		createdAt: timestamp("created_at").defaultNow(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_access_control_user_id").on(table.userId),
		index("idx_access_control_project_id").on(table.projectId),
	],
);

/* ============================================================================
 * 4. APP CONFIGURATIONS & INTEGRATIONS
 * ============================================================================ */

export const encodingTypeEnum = pgEnum("encoding_types", ["plaintext", "base64", "hex"]);

export const appConfigDataTypeEnum = pgEnum("app_config_data_types", [
	"string",
	"number",
	"boolean",
]);

const encodingTypeValues = z.enum(encodingTypeEnum.enumValues);
const appConfigDataTypeValues = z.enum(appConfigDataTypeEnum.enumValues);

export type AppConfigEncodingTypes = z.infer<typeof encodingTypeValues>;
export type AppConfigDataTypes = z.infer<typeof appConfigDataTypeValues>;

export const appConfigEntity = pgTable(
	"app_config",
	{
		id: serial().primaryKey(),
		keyName: varchar("key_name", { length: 100 }),
		description: text(),
		value: text(),
		/** The development environment's value, stored exactly like `value` (#733). */
		devValue: text("dev_value"),
		/** Development reads `value` instead of `devValue`. Off by default: dev has its own. */
		syncDev: boolean("sync_dev").default(false).notNull(),
		projectId: varchar("project_id", { length: 50 }).references(() => projectsEntity.id, {
			onDelete: "cascade",
		}),
		isEncrypted: boolean("is_encrypted").default(false),
		encodingType: encodingTypeEnum("encoding_type"),
		dataType: appConfigDataTypeEnum("data_type").default("string"),
		createdAt: timestamp("created_at").defaultNow(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_app_config_key_name").on(table.keyName),
		index("idx_app_config_project_id").on(table.projectId),
		index("idx_app_config_is_encrypted").on(table.isEncrypted),
		index("idx_app_config_encoding_type").on(table.encodingType),
		index("idx_app_config_key_name_fts").using(
			"gin",
			sql`to_tsvector('english', ${table.keyName})`,
		),
		index("idx_app_config_desc_fts").using(
			"gin",
			sql`to_tsvector('english', coalesce(${table.description}, ''))`,
		),
	],
);

export const integrationsEntity = pgTable(
	"integrations",
	{
		id: uuid()
			.$defaultFn(() => generateID())
			.primaryKey(),
		name: varchar({ length: 255 }),
		group: varchar({ length: 255 }),
		variant: varchar({ length: 255 }),
		config: jsonb(),
		/** The development environment's config, same shape as `config` (#733). */
		devConfig: jsonb("dev_config"),
		/** Development reads `config` instead of `devConfig`. Off by default: dev has its own. */
		syncDev: boolean("sync_dev").default(false).notNull(),
		tags: varchar({ length: 255 }).default(""),
		projectId: varchar("project_id", { length: 50 }).references(() => projectsEntity.id, {
			onDelete: "cascade",
		}),
		createdAt: timestamp("created_at").defaultNow(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_integrations_name").on(table.name),
		index("idx_integrations_group").on(table.group),
		index("idx_integrations_variant").on(table.variant),
		index("idx_integrations_tags").on(table.tags),
		index("idx_integrations_project_id").on(table.projectId),
		index("idx_integrations_name_fts").using("gin", sql`to_tsvector('english', ${table.name})`),
		// Users search integrations by what they are ("postgres", "openai") as
		// often as by what they named them.
		index("idx_integrations_meta_fts").using(
			"gin",
			sql`to_tsvector('english', coalesce(${table.group}, '') || ' ' || coalesce(${table.variant}, '') || ' ' || coalesce(${table.tags}, ''))`,
		),
	],
);

export const KNOWLEDGE_SOURCE_TYPES = ["markdown", "url", "llms_txt", "llms_full_txt"] as const;
export type KnowledgeSourceType = (typeof KNOWLEDGE_SOURCE_TYPES)[number];
/** One stored page of a knowledge source, already Markdown (#800). */
export type KnowledgePage = { url?: string; markdown: string; edited?: boolean };

/**
 * A project's custom knowledge base source (#800). URL sources are fetched
 * (GET) at save/refetch time and stored as Markdown `pages`; the AI gateway
 * indexes them next to the built-in docs.
 */
export const knowledgeSourcesEntity = pgTable(
	"knowledge_sources",
	{
		id: uuid()
			.$defaultFn(() => generateID())
			.primaryKey(),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		name: varchar({ length: 100 }).notNull(),
		type: varchar({ length: 20 }).$type<KnowledgeSourceType>().notNull(),
		url: text(),
		/** Header name -> app config key. Never the value itself. */
		headers: jsonb().$type<Record<string, string>>().default({}).notNull(),
		/** llms.txt: the linked page URLs to index */
		selectedPages: jsonb("selected_pages").$type<string[]>().default([]).notNull(),
		pages: jsonb().$type<KnowledgePage[]>().default([]).notNull(),
		enabled: boolean().default(true).notNull(),
		lastFetchedAt: timestamp("last_fetched_at"),
		/** `ok` | `error`; null until a URL source is first fetched */
		lastFetchStatus: varchar("last_fetch_status", { length: 10 }),
		lastFetchError: text("last_fetch_error"),
		createdAt: timestamp("created_at").defaultNow(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [uniqueIndex("uq_knowledge_sources_project_name").on(table.projectId, table.name)],
);

/* ============================================================================
 * 5. ROUTES & WORKFLOW CANVAS
 * ============================================================================ */

export const routesEntity = pgTable(
	"routes",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		name: varchar({ length: 255 }),
		path: text(),
		active: boolean().default(false),
		/** development's own switch (#738): `active` is production. On by default so a new one answers in dev at once. */
		devActive: boolean("dev_active").default(true).notNull(),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, {
				onDelete: "cascade",
			})
			.default(sql`NULL`),
		method: varchar({ length: 8 }),
		bodySchema: jsonb("body_schema"),
		querySchema: jsonb("query_schema"),
		paramsSchema: jsonb("params_schema"),
		/** CPU-stall budget for compiled execution; users may raise but not lower it. */
		timeoutSeconds: integer("timeout_seconds").default(30).notNull(),
		/**
		 * Two independent switches, deliberately not one:
		 * `tracingEnabled` exports spans to the project's own OTEL destination and
		 * stores nothing here; `recordExecution` persists a debug recording for the
		 * portal trace viewer and is expensive, so it stays off by default.
		 * These two are production's; development has its own (#736).
		 */
		tracingEnabled: boolean("tracing_enabled").default(false).notNull(),
		recordExecution: boolean("record_execution").default(false).notNull(),
		...devObservability(),
		/** #597: +1 on every canvas save, in the same transaction. A save naming an older one is refused. */
		canvasRevision: integer("canvas_revision").default(0).notNull(),
		...versionHead(),
		blockKeyCounters: blockKeyCounters(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		createdBy: varchar("created_by", { length: 50 }),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_routes_project_id").on(table.projectId),
		index("idx_routes_path").on(table.path),
		index("idx_routes_name_fts").using("gin", sql`to_tsvector('english', ${table.name})`),
		// `/api/users/:id` is one indivisible token to the text-search parser —
		// splitting on the separators is what makes "users" match.
		index("idx_routes_path_fts").using(
			"gin",
			sql`to_tsvector('english', translate(coalesce(${table.path}, ''), '/:-_', '    '))`,
		),
	],
);

/**
 * A workflow is a background DAG: same canvas, same compiler, no HTTP surface.
 *
 * It is deliberately not a row in `routes` with a flag. A route is defined by
 * how it is addressed — method, path, request schemas — and a workflow has none
 * of that; it is addressed by a trigger. Sharing the table would mean six
 * always-null columns and every route query growing a filter it can forget.
 *
 * The canvas itself is not duplicated: blocks and edges point here through a
 * third parent, exactly as custom blocks do.
 */
export const workflowsEntity = pgTable(
	"workflows",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		name: varchar({ length: 255 }),
		description: text(),
		active: boolean().default(false),
		/** development's own switch (#738): `active` is production. On by default so a new one answers in dev at once. */
		devActive: boolean("dev_active").default(true).notNull(),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, {
				onDelete: "cascade",
			})
			.default(sql`NULL`),
		/** CPU-stall budget. A background job may legitimately want more than a request. */
		timeoutSeconds: integer("timeout_seconds").default(300).notNull(),
		/** Same two independent switches as a route — see `routesEntity`. */
		tracingEnabled: boolean("tracing_enabled").default(false).notNull(),
		recordExecution: boolean("record_execution").default(false).notNull(),
		...devObservability(),
		/** #597: +1 on every canvas save, in the same transaction. A save naming an older one is refused. */
		canvasRevision: integer("canvas_revision").default(0).notNull(),
		...versionHead(),
		blockKeyCounters: blockKeyCounters(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		createdBy: varchar("created_by", { length: 50 }),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_workflows_project_id").on(table.projectId),
		index("idx_workflows_name_fts").using("gin", sql`to_tsvector('english', ${table.name})`),
	],
);

/** What a sandbox's owner can switch; recording is always on, so it is not here. */
export type SandboxSettings = {
	/** spans exported to the project's OTEL destination, as on a route */
	tracingEnabled: boolean;
};

/**
 * A throwaway canvas (#735), private to the user who made it. One graph,
 * compiled twice — as a route served at `/_sandbox/<id>/*` and as a workflow —
 * and only ever published to development. Any number per user, never expires.
 */
export const sandboxesEntity = pgTable(
	"sandboxes",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		userId: varchar("user_id", { length: 50 })
			.references(() => systemUsers.id, { onDelete: "cascade" })
			.notNull(),
		name: varchar({ length: 255 }).notNull(),
		settings: jsonb().$type<SandboxSettings>().default({ tracingEnabled: false }).notNull(),
		/** #597: +1 on every canvas save, in the same transaction. A save naming an older one is refused. */
		canvasRevision: integer("canvas_revision").default(0).notNull(),
		blockKeyCounters: blockKeyCounters(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [index("idx_sandboxes_project_user").on(table.projectId, table.userId)],
);

export const CANVAS_VERSION_KINDS = ["route", "workflow", "custom_block", "middleware"] as const;
export type CanvasVersionKind = (typeof CANVAS_VERSION_KINDS)[number];

/**
 * What a version keeps of a route or workflow canvas (#738): the blocks and
 * edges with their ids and keys, and the settings that define the work. Name,
 * description, the on/off switches and observability stay live and are not here.
 */
export type CanvasSnapshot = {
	blocks: {
		id: string;
		key: string;
		type: string;
		data: unknown;
		position: { x: number; y: number };
	}[];
	edges: {
		id: string;
		from: string;
		to: string;
		fromHandle: string | null;
		toHandle: string | null;
	}[];
	settings: {
		timeoutSeconds: number;
		/** routes only */
		path?: string | null;
		method?: string | null;
		bodySchema?: unknown;
		querySchema?: unknown;
		paramsSchema?: unknown;
		middlewares?: { before: string[]; after: string[] };
		/** routes only; absent in versions committed before response schemas existed */
		responseSchemas?: { statusCode: number; schema: Record<string, unknown> }[];
	};
};

/**
 * What a custom block's version keeps (#740): its canvas, and the definition
 * that is not on it: its inputs and where it may run. The name stays live,
 * because it is the key workers find the block under.
 */
export type CustomBlockSnapshot = Omit<CanvasSnapshot, "settings"> & {
	settings: { inputParams: Record<string, unknown>[] | null; usage: CustomBlockUsage };
};

/**
 * What a middleware's version keeps (#740): its chain, the ids of its custom
 * blocks in run order. It has no canvas, so blocks and edges are always empty.
 * The name stays live.
 */
export type MiddlewareSnapshot = Omit<CanvasSnapshot, "settings"> & {
	settings: { chain: string[] };
};

/** What a version row holds, whatever its kind. */
export type VersionSnapshot = CanvasSnapshot | CustomBlockSnapshot | MiddlewareSnapshot;

/**
 * A committed version of a route, workflow, custom block or middleware (#738,
 * #740). Written once and never changed: nothing updates a row here. It goes
 * with its owner, and the author's email stays when the user is gone.
 */
export const canvasVersionsEntity = pgTable(
	"canvas_versions",
	{
		id: uuid()
			.$defaultFn(() => generateID())
			.primaryKey(),
		kind: varchar({ length: 16 }).$type<CanvasVersionKind>().notNull(),
		/** the owner is exactly one of these four; `kind` says which */
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		...blockOwners(),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		/** v1, v2, … per route, workflow, custom block or middleware */
		versionNumber: integer("version_number").notNull(),
		/** the version the working copy came from when this one was committed */
		parentId: uuid("parent_id").references((): AnyPgColumn => canvasVersionsEntity.id, {
			onDelete: "set null",
		}),
		title: text().notNull(),
		description: text(),
		authorId: varchar("author_id", { length: 50 }).references(() => systemUsers.id, {
			onDelete: "set null",
		}),
		authorEmail: text("author_email"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		snapshot: jsonb("snapshot").$type<VersionSnapshot>().notNull(),
	},
	(table) => [
		uniqueIndex("uq_canvas_versions_route_number").on(table.routeId, table.versionNumber),
		uniqueIndex("uq_canvas_versions_workflow_number").on(table.workflowId, table.versionNumber),
		uniqueIndex("uq_canvas_versions_custom_block_number").on(
			table.customBlockId,
			table.versionNumber,
		),
		uniqueIndex("uq_canvas_versions_middleware_number").on(table.middlewareId, table.versionNumber),
		index("idx_canvas_versions_project_id").on(table.projectId),
		check("canvas_versions_one_target", oneOwner(table)),
	],
);

export const DEPLOYMENT_ACTIONS = ["promote", "rollback"] as const;
export type DeploymentAction = (typeof DEPLOYMENT_ACTIONS)[number];
export const DEPLOYMENT_STATUSES = ["pending", "live", "failed"] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

/** One check a promote ran before going live (#739); the log keeps them as they were. */
export type GateResult = {
	gate: "compile" | "values" | "path" | "custom_blocks" | "tests";
	/** `warning` and `skipped` never stop a deployment; `failed` does */
	status: "passed" | "failed" | "warning" | "skipped";
	message: string;
	/** what the message is about, e.g. the integrations with no production value */
	items?: string[];
	/** the tests gate's run, so the failed checks can be opened (#739) */
	runId?: string;
	/**
	 * The things the message is about, with the ids the portal needs to act on
	 * them (#740): the dependencies with no production version, or the routes and
	 * workflows whose tests failed.
	 */
	refs?: GateRef[];
};

/** One route, workflow, custom block or middleware a gate names. */
export type GateRef = {
	kind: CanvasVersionKind;
	id: string;
	name: string;
	/** a failing suite of that route or workflow */
	suite?: string;
	/** why: the first failed check of that suite */
	reason?: string;
	/** the run that failed, so its checks can be opened */
	runId?: string;
};

/**
 * The log of what went to production (#739): one row per promote or rollback,
 * kept whatever the outcome. It goes with its owner, and the author's email
 * stays when the user is gone.
 */
export const deploymentsEntity = pgTable(
	"deployments",
	{
		id: uuid()
			.$defaultFn(() => generateID())
			.primaryKey(),
		kind: varchar({ length: 16 }).$type<CanvasVersionKind>().notNull(),
		/** the target is exactly one of these four, as for versions; `kind` says which */
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		...blockOwners(),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		versionId: uuid("version_id")
			.references(() => canvasVersionsEntity.id, { onDelete: "cascade" })
			.notNull(),
		action: varchar({ length: 16 }).$type<DeploymentAction>().notNull(),
		description: text().notNull(),
		authorId: varchar("author_id", { length: 50 }).references(() => systemUsers.id, {
			onDelete: "set null",
		}),
		authorEmail: text("author_email"),
		status: varchar({ length: 16 }).$type<DeploymentStatus>().notNull(),
		gates: jsonb("gates").$type<GateResult[]>().default([]).notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		finishedAt: timestamp("finished_at"),
	},
	(table) => [
		index("idx_deployments_route").on(table.routeId, table.createdAt.desc()),
		index("idx_deployments_workflow").on(table.workflowId, table.createdAt.desc()),
		index("idx_deployments_custom_block").on(table.customBlockId, table.createdAt.desc()),
		index("idx_deployments_middleware").on(table.middlewareId, table.createdAt.desc()),
		index("idx_deployments_project_id").on(table.projectId),
		check("deployments_one_target", oneOwner(table)),
	],
);

/**
 * Where a trigger runs. A worker node serves exactly one group and loads only
 * the artifacts that group's triggers need, so memory is something the operator
 * provisions rather than something that grows with every workflow anyone adds.
 *
 * Every project gets a `default` group it never has to think about. Groups
 * become a concept the user manages only when a noisy source deserves its own
 * node.
 */
export const triggerGroupsEntity = pgTable(
	"trigger_groups",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		/** A slug, never renamed: `<project slug>/<name>` is its NodeClaim key (#456). */
		name: varchar({ length: 255 }).notNull(),
		description: text(),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		/** The group a trigger lands in when nobody chose one. One per project,
		 *  and it cannot be deleted — something has to catch a new trigger. */
		isDefault: boolean("is_default").default(false).notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		createdBy: varchar("created_by", { length: 50 }),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_trigger_groups_project_id").on(table.projectId),
		uniqueIndex("uq_trigger_groups_project_name").on(table.projectId, table.name),
	],
);

/**
 * When a workflow runs, and what it receives.
 *
 * A trigger is a row, not a block and not a route. `type` names the source it
 * listens to: `internal` is the one this build ships, and cron and the external
 * connectors are the same row with a different type and their own
 * `integrationId`.
 *
 * A trigger starts exactly one workflow. A trigger is a consumer — a Kafka
 * consumer group, an SQS poller — and a consumer that fanned out to several
 * workflows would have to decide when a partly failed batch is done, and share
 * one connection's commits between graphs that never agreed on them. Two
 * workflows on one source are two triggers.
 *
 * `batchSize` and `maxWaitMs` map onto the broker's fetch as `max_messages` and
 * `expires`. `maxBytes` is applied as the batch is assembled instead — the
 * client refuses a fetch carrying a count limit and a byte limit together. A
 * count cap alone is not a memory bound, which is why `maxBytes` is not
 * nullable.
 */
export const triggersEntity = pgTable(
	"triggers",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		name: varchar({ length: 255 }).notNull(),
		description: text(),
		/** `internal`, `schedule`, a queue (`kafka`, `sqs` …), or a plugin kind (`plugin:<scope>/<name>/…`). */
		type: varchar({ length: 255 }).notNull(),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		/** The workflow it starts. Null is a saved, idle trigger: it has no
		 *  artifact and consumes nothing until one is attached. */
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "set null",
		}),
		/** Or the sandbox it starts (#735); never both. Runs on development only. */
		sandboxId: varchar("sandbox_id", { length: 50 }).references(() => sandboxesEntity.id, {
			onDelete: "cascade",
		}),
		/** Which node runs it. Restricted on delete — a group holding triggers
		 *  cannot vanish and leave them unrunnable. */
		groupId: varchar("group_id", { length: 50 })
			.references(() => triggerGroupsEntity.id, { onDelete: "restrict" })
			.notNull(),
		/** The connector's credentials. Null for `internal` and `cron`, which
		 *  have no external source to authenticate against. */
		integrationId: uuid("integration_id").references(() => integrationsEntity.id, {
			onDelete: "cascade",
		}),
		/** Events coalesced into one run. 1 is queue mode, same code path. */
		batchSize: integer("batch_size").default(1).notNull(),
		/** How long a partial batch waits for the rest before running anyway. */
		maxWaitMs: integer("max_wait_ms").default(0).notNull(),
		/** Memory bound on one batch. Caps the batch before `batchSize` does. */
		maxBytes: integer("max_bytes").default(1048576).notNull(),
		/** Batches in flight. Above 1 forfeits ordering — fine for bulk loads,
		 *  wrong for ordered change data. */
		concurrency: integer().default(1).notNull(),
		/** Static data handed to the workflow, for sources that carry none. */
		payload: jsonb(),
		/** External queues: what to read, in the connector's terms (Kafka: `{ topics }`). */
		source: jsonb(),
		/** `auto` commits after a successful run; `manual` leaves it to the workflow. */
		commitMode: varchar("commit_mode", { length: 10 }).default("auto").notNull(),
		/** Runs of one batch before it is dead-lettered (auto) or handed back (manual). */
		maxAttempts: integer("max_attempts").default(3).notNull(),
		retryDelayMs: integer("retry_delay_ms").default(1000).notNull(),
		/** The schedule spec for a `schedule` trigger, exactly as NATS reads it:
		 *  `@at <rfc3339>`, `@every 5m`, `@daily`, or six-field cron. Null for
		 *  every other type. */
		schedule: varchar({ length: 255 }),
		/** IANA name the schedule is read in. Cron only — an interval has no
		 *  wall clock to be shifted by. */
		timezone: varchar({ length: 64 }).default("UTC").notNull(),
		/** Production's switch; `devActive` is development's (#1072), as on routes and workflows (#738). */
		active: boolean().default(false).notNull(),
		/** A create that leaves it out takes `active`'s value, so an older caller sees no change. */
		devActive: boolean("dev_active").default(false).notNull(),
		/** Why the system switched it off (e.g. its queue was deleted). Cleared when a user re-enables it. */
		disabledReason: text("disabled_reason"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		createdBy: varchar("created_by", { length: 50 }),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_triggers_project_id").on(table.projectId),
		index("idx_triggers_workflow_id").on(table.workflowId),
		index("idx_triggers_sandbox_id").on(table.sandboxId),
		index("idx_triggers_group_id").on(table.groupId),
		index("idx_triggers_integration_id").on(table.integrationId),
		// at most, not exactly: a trigger with neither is a saved, idle one
		check("triggers_one_target", sql`num_nonnulls(${table.workflowId}, ${table.sandboxId}) <= 1`),
	],
);

/** a canvas row hangs off exactly one parent */
const oneParent = (table: {
	routeId: AnyPgColumn;
	customBlockId: AnyPgColumn;
	workflowId: AnyPgColumn;
	sandboxId: AnyPgColumn;
}) =>
	sql`num_nonnulls(${table.routeId}, ${table.customBlockId}, ${table.workflowId}, ${table.sandboxId}) = 1`;

export const blocksEntity = pgTable(
	"blocks",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		/** readable name on its canvas (`response_1`), set by the server on create and never changed */
		key: text().notNull(),
		type: varchar({ length: 100 }),
		position: jsonb("position").$type<{
			x: number;
			y: number;
		}>(),
		data: jsonb("data").$type<any>(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at").$onUpdate(() => new Date()),
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		customBlockId: varchar("custom_block_id", { length: 50 }).references(
			() => customBlocksListEntity.id,
			{
				onDelete: "cascade",
			},
		),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		sandboxId: varchar("sandbox_id", { length: 50 }).references(() => sandboxesEntity.id, {
			onDelete: "cascade",
		}),
	},
	(table) => [
		index("idx_blocks_route_id").on(table.routeId),
		index("idx_blocks_custom_block_id").on(table.customBlockId),
		index("idx_blocks_workflow_id").on(table.workflowId),
		index("idx_blocks_sandbox_id").on(table.sandboxId),
		// a canvas has one parent, so the other columns are NULL there and never clash
		uniqueIndex("uq_blocks_route_key").on(table.routeId, table.key),
		uniqueIndex("uq_blocks_custom_block_key").on(table.customBlockId, table.key),
		uniqueIndex("uq_blocks_workflow_key").on(table.workflowId, table.key),
		uniqueIndex("uq_blocks_sandbox_key").on(table.sandboxId, table.key),
		check("blocks_one_parent", oneParent(table)),
	],
);

export const edgesEntity = pgTable(
	"edges",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		from: varchar({ length: 50 }).references(() => blocksEntity.id, {
			onDelete: "cascade",
		}),
		to: varchar({ length: 50 }).references(() => blocksEntity.id, {
			onDelete: "cascade",
		}),
		fromHandle: varchar("from_handle", { length: 50 }),
		toHandle: varchar("to_handle", { length: 50 }),
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		customBlockId: varchar("custom_block_id", { length: 50 }).references(
			() => customBlocksListEntity.id,
			{
				onDelete: "cascade",
			},
		),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		sandboxId: varchar("sandbox_id", { length: 50 }).references(() => sandboxesEntity.id, {
			onDelete: "cascade",
		}),
	},
	(table) => [
		index("idx_edges_from").on(table.from),
		index("idx_edges_to").on(table.to),
		index("idx_edges_route_id").on(table.routeId),
		index("idx_edges_custom_block_id").on(table.customBlockId),
		index("idx_edges_workflow_id").on(table.workflowId),
		index("idx_edges_sandbox_id").on(table.sandboxId),
		check("edges_one_parent", oneParent(table)),
	],
);

/* ============================================================================
 * 6. TESTING & TEST SUITES
 * ============================================================================ */

/**
 * What a workflow suite feeds the workflow (#487). `source` picks where the
 * value comes from; the other fields stay so switching tabs loses nothing.
 * `mode: "cases"` runs the workflow once per case, "single" once with the value.
 */
export type SuiteInput = {
	source: "raw" | "script" | "loader";
	mode: "single" | "cases";
	/** raw single: any JSON value. raw cases: `[{ name, input }]` */
	raw?: unknown;
	/** a JS block body that returns the value (or the cases) */
	script?: string;
	/** a test-only custom block that returns the value (or the cases) */
	loaderBlockId?: string | null;
	/** budget for the script or loader */
	timeoutMs?: number;
};

/** a suite, and each run of it, tests exactly one route or one workflow */
const oneTarget = (table: { routeId: AnyPgColumn; workflowId: AnyPgColumn }) =>
	sql`num_nonnulls(${table.routeId}, ${table.workflowId}) = 1`;

export const testSuitesEntity = pgTable(
	"test_suites",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		name: varchar({ length: 255 }).notNull(),
		description: text(),
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		/** workflow suites only (#487) */
		input: jsonb("input").$type<SuiteInput | null>(),

		// Mock request data
		headers: jsonb("headers").$type<Record<string, string>>().default({}),
		params: jsonb("params").$type<Record<string, string>>().default({}),
		queryParams: jsonb("query_params").$type<Record<string, string>>().default({}),
		routeParams: jsonb("route_params").$type<Record<string, string>>().default({}),
		/** null sends JSON; see testSuiteCoreSchema for the body shape per type */
		contentType: varchar("content_type", { length: 100 }),
		body: jsonb("body").$type<unknown>(),

		// Assertions
		assertions: jsonb("assertions").$type<any[]>().notNull().default([]),

		// Overrides
		integrationOverrides: jsonb("integration_overrides")
			.$type<Array<{ existingId: string; newId: string }>>()
			.default([]),
		appConfigOverrides: jsonb("app_config_overrides")
			.$type<Array<{ key: string; value: string }>>()
			.default([]),

		// Setup / teardown (#483): test-only custom blocks run before and after the
		// request. Deleting the block clears the field rather than the suite.
		setupBlockId: varchar("setup_block_id", { length: 50 }).references(
			() => customBlocksListEntity.id,
			{ onDelete: "set null" },
		),
		teardownBlockId: varchar("teardown_block_id", { length: 50 }).references(
			() => customBlocksListEntity.id,
			{ onDelete: "set null" },
		),
		setupTimeoutMs: integer("setup_timeout_ms").default(30_000).notNull(),
		teardownTimeoutMs: integer("teardown_timeout_ms").default(30_000).notNull(),
		/** run by itself, after the parallel suites of a run, for a clean slate */
		runAlone: boolean("run_alone").default(false).notNull(),
		/** off keeps the suite out of "Run all" and the promote tests gate (#668) */
		enabled: boolean("enabled").default(true).notNull(),

		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		check("test_suites_one_target", oneTarget(table)),
		index("idx_test_suites_workflow").on(table.workflowId),
	],
);

/** a test-suite hook body: a script, or JSON text that is the block's made-up output */
export type TestHookBody = { kind: "script" | "json"; value: string };

/**
 * A suite's `onBefore` / `onAfter` hooks on one canvas block (#483). Both
 * foreign keys cascade: deleting the suite or the block (the canvas keeps block
 * ids across saves) drops its hooks with no app code.
 */
export const testSuiteBlockHooksEntity = pgTable(
	"test_suite_block_hooks",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		suiteId: varchar("suite_id", { length: 50 })
			.notNull()
			.references(() => testSuitesEntity.id, { onDelete: "cascade" }),
		blockId: varchar("block_id", { length: 50 })
			.notNull()
			.references(() => blocksEntity.id, { onDelete: "cascade" }),
		onBefore: jsonb("on_before").$type<TestHookBody | null>(),
		onAfter: jsonb("on_after").$type<TestHookBody | null>(),
	},
	(table) => [uniqueIndex("uq_test_suite_block_hooks").on(table.suiteId, table.blockId)],
);

export const testRunStatusEnum = pgEnum("test_run_status", [
	"queued",
	"running",
	"passed",
	"failed",
	"timeout",
	"error",
]);

export type TestRunStatus = (typeof testRunStatusEnum.enumValues)[number];

/** One assertion verdict — same shape the in-process runner already returns. */
export type AssertionResult = { success: boolean; message: string };

/** jsonb payload on a single suite run. */
export type SuiteRunResult = {
	success: boolean;
	result: AssertionResult[];
	/** Raw response body the suite's request produced. */
	actualData?: unknown;
	statusCode?: number;
	headers?: Record<string, string>;
	error?: string;
	/** a failed request's real error, for the test results (#671) */
	debug?: DebugError;
	/** teardown failed; the suite keeps its status (#483) */
	teardownError?: string;
	/**
	 * Workflow suites (#487): raw per-case results; the view decides pass/fail.
	 * A route suite has none yet and reads as one case.
	 */
	cases?: CaseResult[];
	counts?: CaseCounts;
};

export type CaseStatus = "passed" | "failed" | "error" | "timeout";
export type CaseCounts = Record<CaseStatus, number> & { total: number };

/** one case of a suite run: what went in, what came out, and the checks on it */
export type CaseResult = {
	index: number;
	name: string;
	status: CaseStatus;
	checks: AssertionResult[];
	durationMs: number;
	input: unknown;
	/** a workflow's `{ successful, output, error }` */
	output?: unknown;
	error?: string;
	/** a failed run's real error: block, cause, user-code stack (#671) */
	debug?: DebugError;
};

/** jsonb payload on the parent run. */
export type TestRunSummary = {
	total: number;
	passed: number;
	failed: number;
	/** disabled suites left out of a run that did not name its suites (#668) */
	skipped?: number;
	/** suite id -> terminal status */
	suites: Record<string, TestRunStatus>;
	error?: string;
};

/**
 * A test run is one request to execute suites for a route: one parent row plus a
 * child row per suite, written as each suite settles so the UI can poll progress.
 *
 * ponytail: results are pinned to no code version — tests always run the latest
 * graph. When version control lands, add `versionId` to BOTH tables, otherwise a
 * past failure can never be reproduced.
 * ponytail: no retention job — rows grow unbounded. Add a scheduled delete
 * (30 days) when the table gets big enough to notice.
 */
export const testRunsEntity = pgTable(
	"test_runs",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		projectId: varchar("project_id", { length: 50 })
			.notNull()
			.references(() => projectsEntity.id, { onDelete: "cascade" }),
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		status: testRunStatusEnum("status").default("queued").notNull(),
		totalSuites: integer("total_suites").notNull(),
		/**
		 * Which graph ran (#739): development is the working copy, production the
		 * promoted version. Both run with development values.
		 */
		env: varchar("env", { length: 16 })
			.$type<"development" | "production">()
			.default("development")
			.notNull(),
		/** set on the runs a promote's tests gate started, so history can tag them */
		deploymentId: uuid("deployment_id").references(() => deploymentsEntity.id, {
			onDelete: "set null",
		}),
		passedCount: integer("passed_count").default(0).notNull(),
		failedCount: integer("failed_count").default(0).notNull(),
		result: jsonb("result").$type<TestRunSummary | null>(),
		durationMs: integer("duration_ms"),
		startedAt: timestamp("started_at"),
		finishedAt: timestamp("finished_at"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
	},
	(table) => [
		index("idx_test_runs_project_route").on(table.projectId, table.routeId, table.createdAt),
		index("idx_test_runs_project_workflow").on(table.projectId, table.workflowId, table.createdAt),
		check("test_runs_one_target", oneTarget(table)),
	],
);

export const testSuiteRunsEntity = pgTable(
	"test_suite_runs",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		testRunId: varchar("test_run_id", { length: 50 })
			.notNull()
			.references(() => testRunsEntity.id, { onDelete: "cascade" }),
		// Denormalized so filtering run history by project needs no join through routes.
		projectId: varchar("project_id", { length: 50 })
			.notNull()
			.references(() => projectsEntity.id, { onDelete: "cascade" }),
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		// Deliberately NOT a foreign key: deleting a suite must not erase the
		// history of the runs that used it.
		testSuiteId: varchar("test_suite_id", { length: 50 }).notNull(),
		status: testRunStatusEnum("status").default("queued").notNull(),
		result: jsonb("result").$type<SuiteRunResult | null>(),
		durationMs: integer("duration_ms"),
		startedAt: timestamp("started_at"),
		finishedAt: timestamp("finished_at"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
	},
	(table) => [
		index("idx_test_suite_runs_run").on(table.testRunId),
		index("idx_test_suite_runs_project").on(table.projectId, table.createdAt),
		check("test_suite_runs_one_target", oneTarget(table)),
	],
);

export const testRunsRelations = relations(testRunsEntity, ({ many, one }) => ({
	suiteRuns: many(testSuiteRunsEntity),
	route: one(routesEntity, {
		fields: [testRunsEntity.routeId],
		references: [routesEntity.id],
	}),
}));

export const testSuiteRunsRelations = relations(testSuiteRunsEntity, ({ one }) => ({
	testRun: one(testRunsEntity, {
		fields: [testSuiteRunsEntity.testRunId],
		references: [testRunsEntity.id],
	}),
}));

export const testSuitesRelations = relations(testSuitesEntity, ({ one }) => ({
	route: one(routesEntity, {
		fields: [testSuitesEntity.routeId],
		references: [routesEntity.id],
	}),
	workflow: one(workflowsEntity, {
		fields: [testSuitesEntity.workflowId],
		references: [workflowsEntity.id],
	}),
}));

export const routesRelations = relations(routesEntity, ({ many }) => ({
	testSuites: many(testSuitesEntity),
}));

/**
 * Per-route knobs that are not worth a column each. One row per route, keyed by
 * the route itself: `route_config` is an open bag so a new setting is a change
 * to `lib/routeConfig.ts`, not a migration. A route with no row uses defaults.
 */
export const httpRouteConfigEntity = pgTable(
	"http_route_config",
	{
		routeId: varchar("route_id", { length: 50 })
			.primaryKey()
			.references(() => routesEntity.id, { onDelete: "cascade" }),
		projectId: varchar("project_id", { length: 50 }).references(() => projectsEntity.id, {
			onDelete: "cascade",
		}),
		routeConfig: jsonb("route_config").$type<Record<string, unknown>>().default({}).notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [index("idx_http_route_config_project_id").on(table.projectId)],
);

/**
 * What a route answers per status code, in the schema editor's format. This is
 * the development copy; a version keeps its own in `CanvasSnapshot` and
 * checkout writes it back here. One schema per route and status code.
 */
export const routeResponseSchemasEntity = pgTable(
	"route_response_schemas",
	{
		id: uuid()
			.$defaultFn(() => generateID())
			.primaryKey(),
		routeId: varchar("route_id", { length: 50 })
			.notNull()
			.references(() => routesEntity.id, { onDelete: "cascade" }),
		statusCode: integer("status_code").notNull(),
		schema: jsonb("schema").$type<Record<string, unknown>>().notNull(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		uniqueIndex("uq_route_response_schemas_route_status").on(table.routeId, table.statusCode),
	],
);

/* ============================================================================
 * 7. CUSTOM BLOCKS EXTENSIONS
 * ============================================================================ */

export const customBlockIconTypeEnum = pgEnum("custom_block_icon_type", ["premade-list", "custom"]);

export const customBlockSourceTypeEnum = pgEnum("custom_block_source_type", [
	"plugin", // from third party sources
	"inhouse", // built-in or can be added as addon but developed by the project maintainers
	"user-defined", // custom defined by the user for their project
]);

export { CUSTOM_BLOCK_USAGES, type CustomBlockUsage } from "../lib/customBlockUsage";
export const customBlockUsageEnum = pgEnum("custom_block_usage", CUSTOM_BLOCK_USAGES);

export const customBlocksListEntity = pgTable(
	"custom_blocks_list",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		name: varchar({ length: 50 }).notNull(),
		label: varchar({ length: 50 }).notNull(),
		description: text(),
		icon: customBlockIconTypeEnum("icon"),
		iconUrl: text("icon_url"), // if custom, then it is either url or base64 encoded. if premade-list, then it is the name of the icon in the list
		projectId: varchar("project_id", { length: 50 }).references(() => projectsEntity.id, {
			onDelete: "cascade",
		}),
		inputParams: jsonb("input_params").$type<Record<string, any>[]>(),
		sourceType: customBlockSourceTypeEnum("source_type").default("user-defined"),
		source: text().default(""), // if plugin, then the name of plugin, if inhouse, then repository url, if user-defined, then empty
		// #534: where the block may run. `test` (#483) is a suite's setup/teardown and never
		// reaches workers; `middleware` is a link in a middleware chain and never sits on a canvas
		usage: customBlockUsageEnum("usage").default("flow").notNull(),
		// #526: markdown shown in the block settings Docs tab
		docs: text(),
		/** #597: +1 on every canvas save, in the same transaction. A save naming an older one is refused. */
		canvasRevision: integer("canvas_revision").default(0).notNull(),
		blockKeyCounters: blockKeyCounters(),
		// #740: development runs this working copy, production its promoted version
		...versionHead(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_custom_blocks_list_project_id").on(table.projectId),
		index("idx_custom_blocks_list_name").on(table.name),
	],
);

/* ============================================================================
 * 8. MIDDLEWARES (#534)
 * ============================================================================ */

/**
 * A named chain of `middleware` custom blocks that routes attach before or after
 * their own flow. Compiled into each attaching route, so it has no artifact of
 * its own — changing one recompiles the routes that use it.
 */
export const middlewaresEntity = pgTable(
	"middlewares",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		name: varchar({ length: 255 }).notNull(),
		description: text(),
		/**
		 * +1 whenever the chain changes (#740), like a canvas save on a route: a
		 * middleware has no canvas, so the chain is what a version holds.
		 */
		canvasRevision: integer("canvas_revision").default(0).notNull(),
		...versionHead(),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [uniqueIndex("uq_middlewares_project_name").on(table.projectId, table.name)],
);

/** a middleware's chain: custom blocks in run order, each at most once */
export const middlewareBlocksEntity = pgTable(
	"middleware_blocks",
	{
		middlewareId: varchar("middleware_id", { length: 50 })
			.references(() => middlewaresEntity.id, { onDelete: "cascade" })
			.notNull(),
		// restrict: deleting a block a chain still uses is refused, not silently dropped
		customBlockId: varchar("custom_block_id", { length: 50 })
			.references(() => customBlocksListEntity.id, { onDelete: "restrict" })
			.notNull(),
		position: integer().notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.middlewareId, table.customBlockId] }),
		index("idx_middleware_blocks_custom_block_id").on(table.customBlockId),
	],
);

export const MIDDLEWARE_PHASES = ["before", "after"] as const;
export type MiddlewarePhase = (typeof MIDDLEWARE_PHASES)[number];
export const middlewarePhaseEnum = pgEnum("middleware_phase", MIDDLEWARE_PHASES);

/** a route's middlewares; the PK makes each one attachable once, in either phase */
export const routeMiddlewaresEntity = pgTable(
	"route_middlewares",
	{
		routeId: varchar("route_id", { length: 50 })
			.references(() => routesEntity.id, { onDelete: "cascade" })
			.notNull(),
		// cascade: deleting a middleware detaches it from every route
		middlewareId: varchar("middleware_id", { length: 50 })
			.references(() => middlewaresEntity.id, { onDelete: "cascade" })
			.notNull(),
		phase: middlewarePhaseEnum("phase").notNull(),
		position: integer().notNull(),
	},
	(table) => [
		primaryKey({ columns: [table.routeId, table.middlewareId] }),
		index("idx_route_middlewares_middleware_id").on(table.middlewareId),
	],
);

/**
 * A project's npm packages (#477): the manifest and the lockfile the admin
 * resolved it to. Workers install from the lockfile alone, so every node runs
 * the same versions. Latest only — `version` bumps on every change and a save
 * only lands if it is still the version the change was based on.
 */
export const projectDependenciesEntity = pgTable("project_dependencies", {
	projectId: varchar("project_id", { length: 50 })
		.primaryKey()
		.references(() => projectsEntity.id, { onDelete: "cascade" }),
	version: integer().notNull(),
	packageJson: text("package_json").notNull(),
	lockfile: text().notNull(),
	updatedBy: varchar("updated_by", { length: 50 }),
	updatedAt: timestamp("updated_at")
		.defaultNow()
		.notNull()
		.$onUpdate(() => new Date()),
});

export const PLUGIN_SOURCES = ["upload", "npm", "url", "fs"] as const;
export const pluginSourceEnum = pgEnum("plugin_source", PLUGIN_SOURCES);
export const PLUGIN_APPROVALS = ["pending", "approved", "rejected"] as const;
export const pluginApprovalEnum = pgEnum("plugin_approval", PLUGIN_APPROVALS);
export const pluginStatusEnum = pgEnum("plugin_status", ["ok", "error"]);

/** what a plugin's blocks may reach through `ctx` */
export type PluginPermissions = { integrations: string[]; appconfig: boolean };
/** the approved version a pending upgrade replaces: it keeps loading until the upgrade is approved */
export type PluginLiveVersion = {
	version: string;
	integrity: string;
	source: (typeof PLUGIN_SOURCES)[number];
	location: string;
	manifest: FluxifyManifest;
	permissions: PluginPermissions | null;
	/** its README.md, kept so rejecting an upgrade brings the approved version's back */
	readme?: string | null;
};

/**
 * A project's plugin (#857): the lock entry for the one version it runs. The
 * manifest (`fluxify.json`) is authoritative for its blocks; nothing loads
 * until a creator approves this exact `name + version + integrity`.
 */
export const pluginsEntity = pgTable(
	"plugins",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		/** `scope/name`, the plugin's permanent identity */
		name: varchar({ length: 214 }).notNull(),
		version: varchar({ length: 64 }).notNull(),
		source: pluginSourceEnum("source").notNull(),
		/** object key, npm spec, URL or path, by `source` */
		location: text().notNull(),
		integrity: text().notNull(),
		/** the docs link, from the manifest */
		url: text().notNull(),
		sdkRange: varchar("sdk_range", { length: 64 }).notNull(),
		manifest: jsonb().$type<FluxifyManifest>().notNull(),
		/** the package's README.md, size-capped; never sent with the list */
		readme: text(),
		approval: pluginApprovalEnum("approval").default("pending").notNull(),
		approvedBy: varchar("approved_by", { length: 50 }),
		approvedAt: timestamp("approved_at"),
		/** frozen at approval: what the manifest asked for then */
		permissions: jsonb().$type<PluginPermissions>(),
		/** set while an upgrade of an approved plugin waits for approval (#860) */
		live: jsonb().$type<PluginLiveVersion>(),
		devEnabled: boolean("dev_enabled").default(true).notNull(),
		prodEnabled: boolean("prod_enabled").default(false).notNull(),
		status: pluginStatusEnum("status").default("ok").notNull(),
		lastError: text("last_error"),
		scannedAt: timestamp("scanned_at"),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		updatedAt: timestamp("updated_at")
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [uniqueIndex("uq_plugins_project_name").on(table.projectId, table.name)],
);

export const PLUGIN_URL_STATUSES = ["awaiting_fetch", "fetched", "failed"] as const;
export const pluginUrlStatusEnum = pgEnum("plugin_url_status", PLUGIN_URL_STATUSES);

/**
 * A tarball URL waiting for a creator to say it may be fetched (#858). Nothing
 * is known about the plugin until it is downloaded: no name, version or manifest.
 * That is why this is a table of its own and not a state of `plugins`, whose
 * rows are keyed by name and carry a manifest. The fetch turns a request into a
 * pending plugin through the normal registration.
 */
export const pluginUrlRequestsEntity = pgTable("plugin_url_requests", {
	id: varchar({ length: 50 })
		.primaryKey()
		.$defaultFn(() => generateID()),
	projectId: varchar("project_id", { length: 50 })
		.references(() => projectsEntity.id, { onDelete: "cascade" })
		.notNull(),
	url: text().notNull(),
	status: pluginUrlStatusEnum("status").default("awaiting_fetch").notNull(),
	requestedBy: varchar("requested_by", { length: 50 }).notNull(),
	/** who let the fetch happen */
	fetchedBy: varchar("fetched_by", { length: 50 }),
	/** the plugin the fetch registered */
	pluginName: varchar("plugin_name", { length: 214 }),
	lastError: text("last_error"),
	createdAt: timestamp("created_at").defaultNow().notNull(),
	updatedAt: timestamp("updated_at")
		.defaultNow()
		.notNull()
		.$onUpdate(() => new Date()),
});

// Custom block canvases live in `blocks`/`edges` alongside route canvases —
// see `modules/canvas`. The old `custom_block_graphs` table is gone.

/* ============================================================================
 * INSTANCE SETTINGS (dynamic public/private config, e.g. SSO/auth mode)
 * ============================================================================ */

export const instanceSettingCategoryEnum = pgEnum("instance_setting_category", [
	"auth",
	"featureflags",
	"orchestration",
	"hosting",
	"plugins",
]); // add values as new categories appear

export const instanceSettingsEntity = pgTable("instance_settings", {
	id: varchar({ length: 50 })
		.primaryKey()
		.$defaultFn(() => generateID()),
	key: varchar({ length: 100 }).notNull().unique(),
	category: instanceSettingCategoryEnum("category").notNull(),
	value: jsonb().$type<Record<string, unknown>>().notNull(),
	isPublic: boolean("is_public").default(false).notNull(),
	createdAt: timestamp("created_at").defaultNow().notNull(),
	updatedAt: timestamp("updated_at")
		.defaultNow()
		.notNull()
		.$onUpdate(() => new Date()),
});

/**
 * The edition picked in the admin UI. One row, id `current`; no row means the
 * default edition. Not an `instance_settings` row: that category is writable
 * through the settings API and rebuilt on every boot.
 */
export const instanceLicenseEntity = pgTable("instance_license", {
	id: varchar({ length: 20 }).primaryKey().default("current"),
	/** The key, encrypted with MASTER_ENCRYPTION_KEY. Null is community. */
	key: text("key"),
	/** Who confirmed non-commercial use, and when. Null for any other edition. */
	confirmedBy: varchar("confirmed_by", { length: 50 }).references(() => systemUsers.id, {
		onDelete: "set null",
	}),
	confirmedAt: timestamp("confirmed_at"),
	updatedAt: timestamp("updated_at")
		.defaultNow()
		.notNull()
		.$onUpdate(() => new Date()),
});

/* ============================================================================
 * ORCHESTRATION (worker node registry — issue #316)
 * ============================================================================ */

export const nodeTypeEnum = pgEnum("node_type", [...NODE_TYPES]);
export const nodeStateEnum = pgEnum("node_state", [...NODE_STATES]);
export const nodeReasonEnum = pgEnum("node_reason", [...NODE_REASONS]);

/** Which environment a node serves (#732). Declared here because a claim names it too. */
export const fluxifyEnvEnum = pgEnum("fluxify_env", ["production", "development"]);

/**
 * A request for capacity, and the only thing that ever causes a node to exist.
 * Creating a project provisions nothing.
 *
 * Written by admin, read by the orchestrator — the mirror image of the node
 * rows below, which the orchestrator writes and admin only reads. Neither side
 * writes the other's rows.
 *
 * The claim is the **scalable unit**: its replicas are identical, so scaling is
 * a number on this row rather than more rows, and there is nothing for a
 * scheduler to choose between.
 */
export const nodeClaimsEntity = pgTable(
	"node_claims",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		/**
		 * The project whose work this claim's nodes serve. **Null serves every
		 * project** — the catch-all a worker sees as `WORKER_PROJECT_ID=*`, which
		 * is the only shape community and non-commercial can claim. A node serves
		 * one project or all of them, never a subset.
		 */
		projectId: varchar("project_id", { length: 50 }).references(() => projectsEntity.id, {
			onDelete: "cascade",
		}),
		/**
		 * Which environment this claim's nodes serve (#742). A **development**
		 * claim runs workers with `FLUXIFY_ENV=development`: they take no license
		 * slot, never autoscale, and are only reached on the development paths
		 * (`/_sandbox`, `/_/dev`). It is set when the claim is made and travels
		 * with it — a worker has one environment, so changing it replaces the
		 * containers rather than re-pointing them.
		 */
		env: fluxifyEnvEnum("env").default("production").notNull(),
		type: nodeTypeEnum("type").notNull(),
		/**
		 * Trigger groups a `workflow` or `both` claim serves, enumerated — `*` as a
		 * group selection is not implemented. Empty for a `route` claim, which
		 * covers all of that project's routes and has nothing further to choose.
		 *
		 * ponytail: a jsonb list rather than a join table. It costs referential
		 * integrity — deleting a group leaves a dead id here, which the projection
		 * drops — and buys one table instead of two. Promote it if a query ever
		 * needs "which claims name this group".
		 */
		groupIds: jsonb("group_ids").$type<string[]>().default([]).notNull(),
		/** Identical containers to run for this claim. Each one consumes a license slot. */
		replicas: integer().default(1).notNull(),
		/**
		 * How far the claim may autoscale above `replicas`, which is then its
		 * floor. Null runs exactly `replicas`. The orchestrator clamps it every
		 * pass to what the pool and license leave room for (#428).
		 */
		maxReplicas: integer("max_replicas"),
		/**
		 * Optional settings, one key each — today `resources` (cpu / memory per
		 * node). Platform-neutral on purpose: see `claimMetadata.ts` (#429).
		 */
		metadata: jsonb().$type<ClaimMetadata>().default({}).notNull(),
		// With time zone, like every timestamp on the three orchestration tables.
		// These are read back and rendered as "3m ago": through Bun's SQL driver a
		// `timestamp without time zone` comes back shifted by the reader's offset,
		// which put every event an hour in the future and made the history read
		// "0s ago" for all of them.
		createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
		createdBy: varchar("created_by", { length: 50 }),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		index("idx_node_claims_project_id").on(table.projectId),
		// the projection allocates scarce slots oldest-claim-first, so this is the
		// order it reads in
		index("idx_node_claims_created_at").on(table.createdAt),
	],
);

/**
 * One container. Written by the orchestrator, read by admin.
 *
 * `(claim, replica_index)` is the node's stable identity: it is what lets the
 * reconciler match a desired node to the container that already serves it
 * without keeping a placement decision anywhere, because there was never a
 * placement decision to keep.
 *
 * Liveness is deliberately **not** here — a heartbeat per node every few
 * seconds would be write amplification, and TTL expiry in NATS KV *is* the
 * liveness mechanism (§8). The status surfaces join the two.
 */
export const workerNodesEntity = pgTable(
	"worker_nodes",
	{
		/** The node id: `<claimId>.<replica>` on Docker, the pod name (up to ~68 characters) on Kubernetes. */
		id: varchar({ length: 100 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		claimId: varchar("claim_id", { length: 50 })
			.references(() => nodeClaimsEntity.id, { onDelete: "cascade" })
			.notNull(),
		/** 0-based. Stable on Docker, where it names the container; on Kubernetes a pod's place by name, for display. */
		replicaIndex: integer("replica_index").notNull(),
		/** Copied from the claim so a node row reads on its own. Null is the catch-all. */
		projectId: varchar("project_id", { length: 50 }),
		type: nodeTypeEnum("type").notNull(),
		groupIds: jsonb("group_ids").$type<string[]>().default([]).notNull(),
		/**
		 * Project:group pairs a dedicated claim already owns, which a catch-all
		 * node must not also serve. An exclusion list rather than a positive one,
		 * so a newly created group falls to the catch-all automatically.
		 */
		excludedGroups: jsonb("excluded_groups").$type<string[]>().default([]).notNull(),
		state: nodeStateEnum("state").notNull().default("pending"),
		reason: nodeReasonEnum("reason"),
		/** What is actually running, for a version skew that the image tag alone would hide. */
		image: varchar({ length: 255 }),
		/** Platform handle: a Docker container id, or a pod name on k8s. Null while pending. */
		containerId: varchar("container_id", { length: 100 }),
		createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
		/** When the last pass observed this node — shown as "observed 4s ago". */
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		// Not unique: a pod's number is its place by name, so pods trade numbers
		// as they come and go. The id is what identifies a node.
		index("idx_worker_nodes_claim_replica").on(table.claimId, table.replicaIndex),
		index("idx_worker_nodes_project_id").on(table.projectId),
		index("idx_worker_nodes_state").on(table.state),
	],
);

/**
 * What the orchestrator did, so a node that flapped at 3am can be explained
 * after the fact. Append-only; nothing reads it to make a decision.
 */
export const orchestrationEventsEntity = pgTable(
	"orchestration_events",
	{
		id: serial().primaryKey(),
		/** Kept if the node row is deleted — the interesting events are the removals. */
		nodeId: varchar("node_id", { length: 100 }),
		claimId: varchar("claim_id", { length: 50 }),
		projectId: varchar("project_id", { length: 50 }),
		/** `created`, `removed`, `scaled`, `drained`, `state_changed`, … */
		action: varchar({ length: 50 }).notNull(),
		reason: nodeReasonEnum("reason"),
		detail: jsonb().$type<Record<string, unknown>>(),
		createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		index("idx_orchestration_events_node_id").on(table.nodeId),
		index("idx_orchestration_events_created_at").on(table.createdAt),
	],
);

export const systemLogLevelEnum = pgEnum("system_log_level", ["info", "warn", "error"]);

/**
 * What the platform did to a user's resources — a compile that failed, a route
 * that was not deployed — so it can be shown in the UI instead of only stdout.
 * Not application logs. One row per `type` + resource: a new write replaces the
 * last, so the table holds current state rather than a history stdout already has.
 *
 * `resourceType` + `resourceId` point at the owning row without a foreign key:
 * a log must outlive the thing it describes, and one table serves every kind.
 */
export const systemLogsEntity = pgTable(
	"system_logs",
	{
		id: serial().primaryKey(),
		/** null for instance-wide entries */
		projectId: varchar("project_id", { length: 50 }),
		/** `route`, `workflow`, `custom_block`, `project`, … */
		resourceType: varchar("resource_type", { length: 50 }).notNull(),
		resourceId: varchar("resource_id", { length: 50 }).notNull(),
		/** what produced it: `compile`, `runtime`, … */
		type: varchar({ length: 50 }).notNull(),
		level: systemLogLevelEnum().notNull(),
		message: text().notNull(),
		detail: jsonb().$type<Record<string, unknown>>(),
		/** a `runtime` row's recording (#731); the row goes with the run */
		runId: uuid("run_id").references(() => traceRunsEntity.id, { onDelete: "cascade" }),
		updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		// one row per resource, except `runtime`, which appends one per failed run (#731)
		uniqueIndex("uq_system_logs_resource")
			.on(table.type, table.resourceId, table.resourceType)
			.where(sql`${table.type} <> 'runtime'`),
		index("idx_system_logs_run_id").on(table.runId),
		index("idx_system_logs_project_id").on(table.projectId, table.updatedAt),
	],
);

/* ============================================================================
 * 9. EXECUTION RECORDINGS (#254)
 * ============================================================================ */

/**
 * How a recorded run or block ended; also a condition block's chosen branch.
 * `cancelled` is a run's only: a workflow run the user stopped (#1035).
 */
export const traceOutcomeEnum = pgEnum("trace_outcome", ["success", "failure", "cancelled"]);

/**
 * One recorded run of a route or workflow with `recordExecution` on. Written by
 * the admin's recordings consumer, never by a worker. Deleted after
 * `RECORDING_MAX_AGE_DAYS` by the daily retention job; its spans go with it.
 *
 * `routeVersion` / `workflowVersion` are the artifact's own build identity (the compile
 * timestamp in development, the version id in production); internal only. `versionId`
 * is the version a run served (#782). `parentRunId` links a run forked by an async
 * custom block back to the span
 * that started it — no foreign key, the parent may be gone or not yet written.
 */
export const traceRunsEntity = pgTable(
	"trace_runs",
	{
		/** the recorder's run id, so a redelivered run lands on the same row */
		id: uuid().primaryKey(),
		projectId: varchar("project_id", { length: 50 })
			.notNull()
			.references(() => projectsEntity.id, { onDelete: "cascade" }),
		routeId: varchar("route_id", { length: 50 }).references(() => routesEntity.id, {
			onDelete: "cascade",
		}),
		workflowId: varchar("workflow_id", { length: 50 }).references(() => workflowsEntity.id, {
			onDelete: "cascade",
		}),
		/** a sandbox's run (#735), over HTTP or as a workflow; always recorded */
		sandboxId: varchar("sandbox_id", { length: 50 }).references(() => sandboxesEntity.id, {
			onDelete: "cascade",
		}),
		routeVersion: varchar("route_version", { length: 50 }),
		workflowVersion: varchar("workflow_version", { length: 50 }),
		/**
		 * The version a run served (#782): the id of a `canvas_versions` row, set by
		 * any worker that runs a versioned artifact — production traffic, a prod-env
		 * test run and the promote gate's candidate run. Null on a run of the working
		 * copy. No foreign key: a recording may arrive after, or outlive, its version.
		 */
		versionId: uuid("version_id"),
		startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
		/** null means the run never finished */
		endedAt: timestamp("ended_at", { withTimezone: true }),
		outcome: traceOutcomeEnum("outcome").notNull(),
		statusCode: integer("status_code"),
		/** a value or the run was cut to fit the recorder's caps */
		truncated: boolean().default(false).notNull(),
		/** spans the recorder refused once full; non-zero means the run is incomplete */
		droppedSpans: integer("dropped_spans").default(0).notNull(),
		parentRunId: uuid("parent_run_id"),
		parentSeq: integer("parent_seq"),
		spanCount: integer("span_count").notNull(),
		/** null on a normal run; a test run's link back to its suite and case (#627) */
		metadata: jsonb().$type<TraceRunMetadata | null>(),
		/** the worker's environment (#736); a sandbox run is always development */
		env: fluxifyEnvEnum("env").default("production").notNull(),
	},
	(table) => [
		index("idx_trace_runs_project_route").on(
			table.projectId,
			table.routeId,
			table.startedAt.desc(),
		),
		index("idx_trace_runs_project_workflow").on(
			table.projectId,
			table.workflowId,
			table.startedAt.desc(),
		),
		// retention deletes by age in batches; without this every batch is a full scan
		index("idx_trace_runs_started_at").on(table.startedAt),
		// run detail lists the async child runs a run forked
		index("idx_trace_runs_parent_run_id").on(table.parentRunId),
		// a test run's results look up their traces by test run id (#627); partial, so
		// normal runs, which leave metadata null, cost nothing
		index("idx_trace_runs_test_run_id")
			.on(sql`(${table.metadata}->>'testRunId')`)
			.where(sql`${table.metadata} is not null`),
		index("idx_trace_runs_project_sandbox").on(
			table.projectId,
			table.sandboxId,
			table.startedAt.desc(),
		),
		check(
			"trace_runs_one_target",
			sql`num_nonnulls(${table.routeId}, ${table.workflowId}, ${table.sandboxId}) = 1`,
		),
	],
);

/**
 * One block execution inside a recorded run. `(run_id, seq)` is the key and the
 * redelivery dedupe at once. `blockId` belongs to the route's or workflow's
 * canvas, or to the custom block named by `customBlockId` when it ran inside one.
 */
export const traceSpansEntity = pgTable(
	"trace_spans",
	{
		runId: uuid("run_id")
			.notNull()
			.references(() => traceRunsEntity.id, { onDelete: "cascade" }),
		seq: integer().notNull(),
		parentSeq: integer("parent_seq"),
		blockId: text("block_id").notNull(),
		blockType: text("block_type").notNull(),
		blockName: text("block_name"),
		/** no foreign key: a recording outlives an edit or delete of the block. 500: a plugin block's library id is long (#952) */
		customBlockId: varchar("custom_block_id", { length: 500 }),
		/** set on a middleware's own span (#579) */
		middleware: jsonb().$type<TraceSpanRecord["middleware"]>(),
		startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
		endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
		outcome: traceOutcomeEnum("outcome").notNull(),
		branch: traceOutcomeEnum("branch"),
		error: text(),
		input: jsonb(),
		output: jsonb(),
		truncated: boolean().default(false).notNull(),
		/** non-standard span info, e.g. a test mock (#627); null on normal runs */
		metadata: jsonb().$type<TraceSpanMetadata | null>(),
	},
	(table) => [primaryKey({ columns: [table.runId, table.seq] })],
);

export * from "./agent-schema";

/* ============================================================================
 * 10. AUDIT LOGS (#833, EE)
 * ============================================================================ */

/**
 * Who changed what. Written by the admin's audit consumer in batches, never by
 * a worker. No foreign keys: a row outlives its project, which is why the
 * project's name and slug are copied onto it. Property names only, never values.
 */
export const auditEventsEntity = pgTable(
	"audit_events",
	{
		/** the event's uuidv7, so a redelivered event lands on the same row */
		id: uuid().primaryKey(),
		ts: timestamp({ withTimezone: true }).notNull(),
		actorId: varchar("actor_id", { length: 100 }).notNull(),
		actorEmail: varchar("actor_email", { length: 320 }).notNull(),
		source: varchar({ length: 10 }).notNull(),
		/** null for instance-level events */
		projectId: varchar("project_id", { length: 50 }),
		projectName: varchar("project_name", { length: 200 }),
		projectSlug: varchar("project_slug", { length: 200 }),
		resourceType: varchar("resource_type", { length: 50 }).notNull(),
		resourceId: varchar("resource_id", { length: 100 }).notNull(),
		action: varchar({ length: 50 }).notNull(),
		changedFields: jsonb("changed_fields").$type<string[]>().notNull(),
		status: varchar({ length: 10 }).notNull(),
		message: text(),
	},
	(table) => [
		index("idx_audit_events_project_ts").on(table.projectId, table.ts),
		index("idx_audit_events_actor_ts").on(table.actorId, table.ts),
		index("idx_audit_events_ts").on(table.ts),
	],
);

/* ============================================================================
 * 11. PROJECT BACKUPS (#1103)
 * ============================================================================ */

export const BACKUP_TYPES = ["manual", "object_storage", "git"] as const;
export const BACKUP_STATUSES = ["running", "succeeded", "failed"] as const;

/**
 * One backup of a project: its history, and for a manual one where the archive
 * is held until it expires. `object_storage` rows (#1106) use the same table;
 * their `destinationKey` is the object's key in the bucket, which is never
 * cleaned up here. A `git` row's (#1150) is the commit's SHA, and its `label`
 * the commit message. A row outlives its archive: `destinationKey` goes null when
 * a manual archive expires, and the row stays as history.
 */
export const projectBackupsEntity = pgTable(
	"project_backups",
	{
		id: varchar({ length: 50 })
			.primaryKey()
			.$defaultFn(() => generateID()),
		projectId: varchar("project_id", { length: 50 })
			.references(() => projectsEntity.id, { onDelete: "cascade" })
			.notNull(),
		type: varchar({ length: 20 }).$type<(typeof BACKUP_TYPES)[number]>().notNull(),
		mode: varchar({ length: 20 }).$type<"backup" | "template">().notNull(),
		/** the resource sections that were asked for */
		sections: jsonb().$type<string[]>().notNull(),
		/** each written section's format version; empty until the run finishes */
		formatVersions: jsonb("format_versions").$type<Record<string, number>>().default({}).notNull(),
		/** the Fluxify release that made it; null until the run finishes */
		release: varchar({ length: 100 }),
		sizeBytes: integer("size_bytes"),
		status: varchar({ length: 20 })
			.$type<(typeof BACKUP_STATUSES)[number]>()
			.default("running")
			.notNull(),
		error: text(),
		destinationKey: text("destination_key"),
		/** why it was taken, when not by hand or on schedule: "Before rollback" (#1130), or a git commit's message (#1150) */
		label: text(),
		createdBy: varchar("created_by", { length: 50 }).references(() => systemUsers.id, {
			onDelete: "set null",
		}),
		createdAt: timestamp("created_at").defaultNow().notNull(),
		finishedAt: timestamp("finished_at"),
	},
	(table) => [index("idx_project_backups_project_created").on(table.projectId, table.createdAt)],
);
