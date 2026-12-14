import { type FluxifyManifest, fluxifyManifestSchema, grantIssues } from "@fluxify/sdk/blocks";
import type { User } from "better-auth";
import { z } from "zod";
import { hasProjectAccess } from "../../api/auth/common";
import { republish as republishTrigger } from "../../api/v1/triggers/service";
import { db } from "../../db";
import { deleteArtifact, putArtifact } from "../../db/natsKv";
import type { AuthACL } from "../../db/schema";
import { BadRequestError } from "../../errors/badRequestError";
import { ConflictError } from "../../errors/conflictError";
import { ForbiddenError } from "../../errors/forbidError";
import { NotFoundError } from "../../errors/notFoundError";
import { ENVIRONMENTS } from "../../lib/envValues";
import { audit } from "../audit";
import type { PluginArtifact } from "../compiler/artifacts";
import { requestProjectCompile } from "../compiler/publisher";
import { pluginKey } from "../compiler/subjects";
import {
	allDependentsOf,
	approvalBlockers,
	cycleWith,
	dependencyView,
	variantClashes,
	withDependencyGate,
} from "./dependencies";
import { blockMetaOf, integrationKindsOf, isUsableIn, liveOf, requestedPermissions } from "./meta";
import {
	getPluginRow,
	insertPluginRow,
	listPluginRows,
	type PluginInsert,
	type PluginRecord,
	updatePluginRow,
} from "./repository";
import { withDataIcons } from "./sources/icons";
import { triggerKindsOf } from "./triggerKinds";
import { pluginTriggerRows } from "./triggerUsage";
import { assertUpgradeSafe } from "./upgrade";
import { syncProjectPluginVariants } from "./variants";

/**
 * The plugin registry (#857). Sources (P2) hand a version over with
 * `registerPluginVersion`; a creator approves it; workers find what they may
 * load in the artifact bucket. Nothing here imports plugin code.
 */

export type Caller = { user: User & { isSystemAdmin: boolean }; acl: AuthACL[] };
export type PluginVersion = {
	/** `fluxify.json`, unparsed: it is validated here */
	manifest: unknown;
	/** the package's version (`package.json`); `fluxify.json` carries none */
	version: string;
	/** the package's README.md, when it has one */
	readme?: string | null;
	source: PluginRecord["source"];
	location: string;
	integrity: string;
	/**
	 * The plugin this version upgrades, when it is one (an upload from the
	 * plugin's own page): a manifest naming another plugin is refused.
	 */
	expectedName?: string;
};

function parseManifest(raw: unknown): FluxifyManifest {
	const parsed = fluxifyManifestSchema.safeParse(raw);
	if (!parsed.success)
		throw new BadRequestError(`Invalid fluxify.json: ${z.prettifyError(parsed.error)}`);
	return parsed.data;
}

async function rowFor(projectId: string, name: string) {
	const row = await getPluginRow(projectId, name);
	if (!row) throw new NotFoundError(`Plugin ${name} is not installed in this project`);
	return row;
}

/**
 * Records the version a source fetched. A new plugin waits for approval. The
 * same integrity changes nothing. Anything else is new code (the manifest is
 * inside what the integrity covers, so asking for more permissions is too), so
 * the plugin goes back to pending. A version that was approved keeps loading
 * until the new one is approved (`live`); nothing that loads changes here.
 */
export async function registerPluginVersion(projectId: string, version: PluginVersion) {
	const manifest = parseManifest(version.manifest);
	if (version.expectedName && manifest.name !== version.expectedName)
		throw new BadRequestError(
			`This is plugin ${manifest.name}, not ${version.expectedName}. A plugin's name never changes; install it as a new plugin instead.`,
		);
	if (!/^\d+\.\d+\.\d+$/.test(version.version))
		throw new BadRequestError(`Plugin version must be an exact version, got '${version.version}'`);
	const fields = {
		version: version.version,
		source: version.source,
		location: version.location,
		integrity: version.integrity,
		url: manifest.url,
		sdkRange: manifest.sdk,
		manifest,
		readme: version.readme ?? null,
	};
	const cycle = cycleWith(await listPluginRows(projectId), manifest);
	if (cycle) throw new BadRequestError(`Plugin dependencies form a cycle: ${cycle}`);
	const existing = await getPluginRow(projectId, manifest.name);
	if (!existing) {
		const row = await insertPluginRow({ projectId, name: manifest.name, ...fields });
		return { plugin: row, changed: true };
	}
	if (existing.integrity === version.integrity) return { plugin: existing, changed: false };
	// the approved version coming back while its upgrade waits: the upgrade is dropped
	if (existing.live?.integrity === version.integrity) {
		const row = await updatePluginRow(existing.id, {
			...fields,
			...existing.live,
			// a live snapshot taken before READMEs were kept has none
			readme: existing.live.readme ?? null,
			approval: "approved",
			live: null,
			updatedAt: new Date(),
		});
		return { plugin: row, changed: true };
	}
	// #860: an approved version keeps loading, in both environments, until its upgrade is approved
	const live =
		existing.approval === "approved"
			? {
					version: existing.version,
					integrity: existing.integrity,
					source: existing.source,
					location: existing.location,
					manifest: existing.manifest,
					permissions: existing.permissions,
					readme: existing.readme,
				}
			: existing.live;
	const row = await updatePluginRow(existing.id, {
		...fields,
		approval: "pending",
		approvedBy: null,
		approvedAt: null,
		status: "ok",
		lastError: null,
		live,
		updatedAt: new Date(),
	});
	return { plugin: row, changed: true };
}

export function assertCreator(caller: Caller, projectId: string) {
	if (!hasProjectAccess(caller.user, caller.acl, projectId, "creator")) throw new ForbiddenError();
}

/**
 * A creator (or above) lets this exact version load, with the permissions its
 * manifest asks for now. `integrity` is what the creator looked at: a version
 * that changed since is refused instead of approved unseen.
 */
export async function approvePlugin(
	projectId: string,
	name: string,
	caller: Caller,
	integrity?: string,
) {
	assertCreator(caller, projectId);
	const row = await rowFor(projectId, name);
	if (integrity && integrity !== row.integrity)
		throw new ConflictError(`Plugin ${name} changed since it was reviewed; review it again`);
	await assertUpgradeSafe(row);
	await assertDependenciesMet(row);
	await assertIntegrationKindsFree(row);
	const approved = await updateAudited(row, {
		approval: "approved",
		approvedBy: caller.user.id,
		approvedAt: new Date(),
		permissions: requestedPermissions(row.manifest),
		live: null,
	});
	await republish(approved, `plugin ${name} approved`);
	return approved;
}

/**
 * Nothing of a rejected plugin loads; `approvedBy`/`approvedAt` record who decided.
 * Rejecting a pending upgrade of an approved plugin only cancels the upgrade:
 * the approved version it would replace keeps loading, untouched.
 */
export async function rejectPlugin(projectId: string, name: string, caller: Caller) {
	assertCreator(caller, projectId);
	const row = await rowFor(projectId, name);
	if (row.approval === "pending" && row.live)
		return updateAudited(row, {
			...row.live,
			readme: row.live.readme ?? null,
			url: row.live.manifest.url,
			sdkRange: row.live.manifest.sdk,
			approval: "approved",
			approvedBy: null,
			approvedAt: null,
			status: "ok",
			lastError: null,
			live: null,
		});
	const rejected = await updateAudited(row, {
		approval: "rejected",
		approvedBy: caller.user.id,
		approvedAt: new Date(),
		permissions: null,
		live: null,
	});
	if (liveOf(row).approval === "approved") await republish(rejected, `plugin ${name} rejected`);
	return rejected;
}

export async function setPluginEnvironments(
	projectId: string,
	name: string,
	envs: { dev: boolean; prod: boolean },
	caller: Caller,
) {
	assertCreator(caller, projectId);
	const row = await rowFor(projectId, name);
	const updated = await updateAudited(row, { devEnabled: envs.dev, prodEnabled: envs.prod });
	if (liveOf(row).approval === "approved")
		await republish(updated, `plugin ${name} environments changed`);
	return updated;
}

/** a decision on the row, audited as the last step of its transaction */
const updateAudited = (row: PluginRecord, values: Partial<PluginInsert>) =>
	db.transaction(async (tx) => {
		const updated = await updatePluginRow(row.id, values, tx);
		await audit.record({
			projectId: row.projectId,
			resourceType: "plugin",
			resourceId: row.id,
			action: "update",
			changedFields: Object.keys(values),
		});
		return updated;
	});

/** a variant another approved plugin provides already is refused (`variantClashes`) */
async function assertIntegrationKindsFree(row: PluginRecord) {
	const clashes = variantClashes(row, await listPluginRows(row.projectId));
	if (clashes.length) throw new ConflictError(clashes.join("; "));
}

/**
 * Every dependency installed in range and approved (#899), and each kind the
 * plugin's blocks use found in it: a manifest built against another version of
 * a dependency is refused here, not when a block first runs.
 */
async function assertDependenciesMet(row: PluginRecord) {
	const rows = await listPluginRows(row.projectId);
	const blockers = approvalBlockers(row, rows);
	if (blockers.length)
		throw new ConflictError(`Plugin ${row.name} cannot be approved yet: ${blockers.join("; ")}`);
	const deps = (row.manifest.dependencies ?? []).map(
		(d) => liveOf(rows.find((r) => r.name === d.plugin)!).manifest,
	);
	const issues = grantIssues(row.manifest, deps);
	if (issues.length)
		throw new BadRequestError(
			`Plugin ${row.name} uses what its dependencies do not provide: ${issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
		);
}

/** the row as an API returns it: a manifest icon is a data URL or absent, never a path */
const withSafeIcons = <R extends PluginRecord>(row: R): R => ({
	...row,
	manifest: withDataIcons(row.manifest),
	live: row.live && { ...row.live, manifest: withDataIcons(row.live.manifest) },
});

/**
 * What an API returns of a row: the READMEs stay out (up to 100 KB each, and
 * `GET /:name/readme` serves one), `hasReadme` says whether the page has a tab.
 */
export const pluginView = <R extends PluginRecord>(row: R) => {
	const { readme, live, ...rest } = withSafeIcons(row);
	return {
		...rest,
		live: live && (({ readme: _, ...kept }) => kept)(live),
		hasReadme: Boolean(readme),
	};
};

export const listPlugins = async (projectId: string) =>
	(await listPluginRows(projectId)).map(pluginView);

/** the README of the version the page shows: the pending upgrade's when there is one */
export const getPluginReadme = async (projectId: string, name: string) => ({
	readme: (await rowFor(projectId, name)).readme,
});
/**
 * With its integration variants (I6), trigger kinds (T2) and dependencies
 * (#899) summarised for the approval page, and `blocked`: where a dependency
 * stops it loading.
 */
export const getPlugin = async (projectId: string, name: string) => {
	const rows = await listPluginRows(projectId);
	const stored = rows.find((r) => r.name === name);
	if (!stored) throw new NotFoundError(`Plugin ${name} is not installed in this project`);
	const row = withSafeIcons(stored);
	const { blocked } = withDependencyGate(rows).find((r) => r.name === name)!;
	return {
		...row,
		integrations: integrationKindsOf(row.manifest),
		triggers: triggerKindsOf(row.manifest),
		dependencies: dependencyView(row, rows),
		...(blocked && { blocked }),
	};
};

/**
 * What workers read: the plugin in each environment it may load in, nowhere
 * else. Approved means approved for this integrity, so the artifact carries it.
 */
async function publishPlugin(row: PluginRecord) {
	const key = pluginKey(row.projectId, row.name);
	await Promise.all(
		ENVIRONMENTS.map((env) =>
			isUsableIn(row, env) ? putArtifact(key, pluginArtifact(row), env) : deleteArtifact(key, env),
		),
	);
}

/** each plugin as it loads (`liveOf`), withdrawn where a dependency stops it (#899) */
export async function publishProjectPlugins(projectId: string) {
	for (const row of withDependencyGate(await listPluginRows(projectId))) await publishPlugin(row);
}

export function pluginArtifact(row: PluginRecord): PluginArtifact {
	return {
		projectId: row.projectId,
		name: row.name,
		version: row.version,
		integrity: row.integrity,
		source: row.source,
		location: row.location,
		approval: "approved",
		permissions: row.permissions ?? { integrations: [], appconfig: false },
		blocks: Object.fromEntries(
			Object.entries(row.manifest.blocks).map(([type, b]) => [
				type,
				{ entry: b.entry, meta: blockMetaOf(b) },
			]),
		),
		...(row.manifest.integrations?.length && { integrations: row.manifest.integrations }),
		...(row.manifest.triggers?.length && { triggers: row.manifest.triggers }),
		publishedAt: new Date().toISOString(),
	};
}

/**
 * Routing on plugin blocks is baked into emitted code, so whatever uses one
 * compiles again: its artifacts gain or lose the block, or fail naming why.
 * ponytail: rebuilds the whole project; narrow it to the plugin's users
 * (`blocks.type` under the plugin's prefix, plus promoted versions) if
 * projects get large.
 */
async function republish(row: PluginRecord, reason: string) {
	// the whole project: the plugins depending on this one load or stop with it (#899)
	await publishProjectPlugins(row.projectId);
	// this replica at once; the others through the artifact watch
	await syncProjectPluginVariants(row.projectId);
	// its triggers follow it, and its dependents': published where it loads, withdrawn where it is off, rows kept
	const followers = allDependentsOf(await listPluginRows(row.projectId), row.name);
	for (const name of [row.name, ...followers])
		for (const trigger of await pluginTriggerRows(row.projectId, name))
			await republishTrigger(trigger);
	await requestProjectCompile(row.projectId, reason);
}
