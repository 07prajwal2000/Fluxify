import z from "zod";
import { PLUGIN_APPROVALS, PLUGIN_SOURCES, PLUGIN_URL_STATUSES } from "../../../db/schema";

export const projectQuerySchema = z.object({ projectId: z.string() });
/** a plugin's `scope/name`, as two path segments or one encoded segment */
export const nameParamSchema = z
	.object({
		scope: z.string().optional(),
		name: z.string().optional(),
		plugin: z.string().optional(),
	})
	.refine((p) => Boolean(p.plugin || (p.scope && p.name)), {
		message: "Missing plugin name",
	});

export const approveBodySchema = z.object({
	/** the integrity the creator reviewed; a plugin that changed since is refused (409) */
	integrity: z.string().optional(),
});

export const environmentsBodySchema = z.object({ dev: z.boolean(), prod: z.boolean() });

const permissionsSchema = z.object({ integrations: z.array(z.string()), appconfig: z.boolean() });

export const pluginSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	name: z.string(),
	version: z.string(),
	source: z.enum(PLUGIN_SOURCES),
	location: z.string(),
	integrity: z.string(),
	url: z.string(),
	sdkRange: z.string(),
	/** `fluxify.json`: its blocks, their params, handles, docs and permissions */
	manifest: z.record(z.string(), z.unknown()),
	approval: z.enum(PLUGIN_APPROVALS),
	/** who approved or rejected it, and when */
	approvedBy: z.string().nullable(),
	approvedAt: z.coerce.string().nullable(),
	/** what the approval granted; null until approved */
	permissions: permissionsSchema.nullable(),
	/** while an upgrade waits for approval: the approved version that keeps loading until then */
	live: z
		.object({
			version: z.string(),
			integrity: z.string(),
			source: z.enum(PLUGIN_SOURCES),
			location: z.string(),
			manifest: z.record(z.string(), z.unknown()),
			permissions: permissionsSchema.nullable(),
		})
		.nullable(),
	devEnabled: z.boolean(),
	prodEnabled: z.boolean(),
	/** whether the version has a README.md; the text itself is `get-plugin-readme` */
	hasReadme: z.boolean(),
	/**
	 * Its integration variants (I6), for the approval page: the kind (a plugin's
	 * own group is namespaced, `acme/crm`), the params that hold an app config
	 * key, and which hooks it brings. Get-plugin only.
	 */
	integrations: z
		.array(
			z.object({
				group: z.string(),
				variant: z.string(),
				label: z.string(),
				ownGroup: z.boolean(),
				secretParams: z.array(z.string()),
				hooks: z.object({ test: z.boolean(), describe: z.boolean(), inspect: z.boolean() }),
			}),
		)
		.optional(),
	/** its trigger kinds (T2), with what each may reach and its secret params. Get-plugin only. */
	triggers: z
		.array(
			z.object({
				kind: z.string(),
				/** the row type a trigger of it has: `plugin:<kind>` */
				type: z.string(),
				label: z.string(),
				description: z.string().optional(),
				permissions: z.object({
					integrations: z.array(z.string()).optional(),
					appconfig: z.boolean().optional(),
				}),
				retry: z.boolean(),
				secretParams: z.array(z.string()),
			}),
		)
		.optional(),
	/** what it depends on (#899), in what state, and what depends on it. Get-plugin only. */
	dependencies: z
		.object({
			dependsOn: z.array(
				z.object({
					plugin: z.string(),
					/** the npm package it installs from */
					package: z.string(),
					range: z.string(),
					installed: z
						.object({ version: z.string(), approval: z.enum(PLUGIN_APPROVALS) })
						.nullable(),
					/** installed, at a version in range */
					satisfied: z.boolean(),
				}),
			),
			usedBy: z.array(
				z.object({
					plugin: z.string(),
					version: z.string(),
					range: z.string(),
					approval: z.enum(PLUGIN_APPROVALS),
				}),
			),
		})
		.optional(),
	/** per environment, why a dependency stops it loading there. Get-plugin only, absent when none does. */
	blocked: z
		.object({ development: z.string().optional(), production: z.string().optional() })
		.optional(),
	status: z.enum(["ok", "error"]),
	lastError: z.string().nullable(),
	scannedAt: z.coerce.string().nullable(),
	createdAt: z.coerce.string(),
	updatedAt: z.coerce.string(),
});

export const readmeSchema = z.object({ readme: z.string().nullable() });

export const listResponseSchema = z.array(pluginSchema);

export const npmBodySchema = z.object({
	/** `name@x.y.z` or `@scope/name@x.y.z`: an exact version, never a range or a tag */
	spec: z.string().min(1).max(300),
	/** install even if a release, or a dependency's, is younger than the project's minimum release age */
	skipReleaseAge: z.boolean().default(false),
});
/** one dependency an install adds: npm `name@version`; `from` is the version it upgrades */
const installStepSchema = z.object({
	name: z.string(),
	plugin: z.string(),
	version: z.string(),
	from: z.string().optional(),
});
export const dependencyPlanSchema = z.object({ dependencies: z.array(installStepSchema) });
export const npmResolveSchema = dependencyPlanSchema.extend({
	/** the npm package */
	name: z.string(),
	/** its Fluxify name */
	plugin: z.string(),
	version: z.string(),
});
export const urlBodySchema = z.object({ url: z.string().min(1).max(2000) });
export const urlParamSchema = z.object({ id: z.string() });
export const fsBodySchema = z.object({
	/** a directory name from `GET fs/discover` */
	path: z.string().min(1).max(255),
});

export const urlRequestSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	url: z.string(),
	status: z.enum(PLUGIN_URL_STATUSES),
	requestedBy: z.string(),
	fetchedBy: z.string().nullable(),
	/** the plugin the fetch registered */
	pluginName: z.string().nullable(),
	lastError: z.string().nullable(),
	createdAt: z.coerce.string(),
	updatedAt: z.coerce.string(),
});

export const fsCandidatesSchema = z.array(
	z.object({
		path: z.string(),
		name: z.string().optional(),
		version: z.string().optional(),
		error: z.string().optional(),
	}),
);

const installStateSchema = z.object({
	version: z.string(),
	integrity: z.string(),
	state: z.enum(["installing", "ready", "error"]),
	error: z.string().optional(),
	failedImports: z.array(z.object({ name: z.string(), error: z.string() })).optional(),
});

export const installStatusSchema = z.object({
	version: z.string(),
	integrity: z.string(),
	/** every live node in an environment the plugin is enabled in has installed this version */
	done: z.boolean(),
	/** a node failed to install this version; the plugin's status and last error say which */
	failed: z.boolean(),
	nodes: z.array(
		z.object({
			nodeId: z.string(),
			type: z.string(),
			env: z.string(),
			/** null until the node reports */
			status: installStateSchema.nullable(),
		}),
	),
});

const userRef = z.object({
	kind: z.enum(["route", "workflow", "custom_block"]),
	id: z.string(),
	name: z.string(),
});

export const usageSchema = z.object({
	/** routes, workflows and custom blocks using one of its blocks */
	blocks: z.array(
		userRef.extend({
			inWorkingCopy: z.boolean(),
			inProduction: z.boolean(),
			nodes: z.array(
				z.object({
					type: z.string(),
					blockId: z.string(),
					where: z.enum(["working_copy", "production"]),
					params: z.array(z.string()),
					handles: z.array(z.string()),
					invoke: z.string(),
				}),
			),
		}),
	),
	/** the project's trigger rows of its kinds */
	triggers: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })),
	/** the project's integrations of its kinds */
	integrations: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			group: z.string(),
			variant: z.string(),
		}),
	),
});

const usedBy = z.array(userRef);
/** the project's integrations of a changed kind */
const integrationUsedBy = z.array(z.object({ id: z.string(), name: z.string() }));
const handlesAndShape = z.object({ handles: z.record(z.string(), z.unknown()), shape: z.string() });
const versionRef = z.object({ version: z.string(), integrity: z.string() });

export const upgradePreviewSchema = z.object({
	/** the approved version that loads now; null for a plugin never approved */
	from: versionRef.nullable(),
	to: versionRef,
	diff: z.object({
		addedBlocks: z.array(z.string()),
		removedBlocks: z.array(z.object({ block: z.string(), usedBy })),
		removedParams: z.array(z.object({ block: z.string(), param: z.string(), usedBy })),
		removedHandles: z.array(z.object({ block: z.string(), handle: z.string(), usedBy })),
		changedInvoke: z.array(
			z.object({
				block: z.string(),
				removed: z.array(z.string()),
				added: z.array(z.string()),
				usedBy,
			}),
		),
		/** an integration param's variants changed; blocks approval while `usedBy` is not empty */
		changedVariants: z.array(
			z.object({ block: z.string(), param: z.string(), change: z.string(), usedBy }),
		),
		changedHandlesOrShape: z.array(
			z.object({ block: z.string(), before: handlesAndShape, after: handlesAndShape }),
		),
		addedPermissions: z.object({ integrations: z.array(z.string()), appconfig: z.boolean() }),
		/** integration variant kinds (`group/variant`) the new version adds */
		addedIntegrations: z.array(z.string()),
		removedIntegrations: z.array(z.object({ kind: z.string(), usedBy: integrationUsedBy })),
		/** `breaking`: blocks approval while `usedBy` is not empty */
		changedIntegrations: z.array(
			z.object({
				kind: z.string(),
				change: z.string(),
				breaking: z.boolean(),
				usedBy: integrationUsedBy,
			}),
		),
		/** trigger kinds the new version adds */
		addedTriggers: z.array(z.string()),
		removedTriggers: z.array(z.object({ kind: z.string(), usedBy: integrationUsedBy })),
		/** `breaking`: blocks approval while `usedBy` (the triggers of the kind) is not empty */
		changedTriggers: z.array(
			z.object({
				kind: z.string(),
				change: z.string(),
				breaking: z.boolean(),
				usedBy: integrationUsedBy,
			}),
		),
		deprecations: z.array(
			z.object({
				block: z.string(),
				param: z.string().optional(),
				handle: z.string().optional(),
				message: z.string(),
				inUse: z.boolean(),
			}),
		),
		/** approving is refused while true */
		blocking: z.boolean(),
		blockers: z.array(z.string()),
	}),
});

/**
 * a refused remove (409) lists the integrations of the plugin's kinds in
 * `details.integrations`, its triggers in `details.triggers`, and the approved
 * plugins that depend on it in `details.dependents` (name, version, range), with
 * the integrations on variants they add to its groups in `details.integrations`
 */
export const removeResponseSchema = z.object({ name: z.string() });
