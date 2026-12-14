import { OTLP_SIGNALS, signalOn } from "@fluxify/adapters/integrations/schemas";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbTransactionType, db } from "../../../../db";
import {
	blocksEntity,
	customBlocksListEntity,
	projectSettingsEntity,
	routesEntity,
	workflowsEntity,
} from "../../../../db/schema";
import { BadRequestError } from "../../../../errors/badRequestError";
import { canvasPluginEntries } from "../../../../modules/plugins/compile";
import { SIGNAL_OF } from "../../projects/settings/keys/upsert/connection";

type Use = { signal: string; where: string };

const OWNERS = [
	{ kind: "route", table: routesEntity, column: blocksEntity.routeId },
	{ kind: "workflow", table: workflowsEntity, column: blocksEntity.workflowId },
	{ kind: "custom block", table: customBlocksListEntity, column: blocksEntity.customBlockId },
] as const;

/**
 * Where the project uses integration `id` for a signal (#1196): a telemetry
 * destination in its settings, or a plugin block's integration param tagged
 * with the signal (the Agent's Traces destination). Working copies only.
 */
export async function signalUsage(
	projectId: string,
	id: string,
	tx: DbTransactionType | typeof db,
) {
	const uses: Use[] = [];
	const settings = await tx
		.select({ key: projectSettingsEntity.key })
		.from(projectSettingsEntity)
		.where(
			and(
				eq(projectSettingsEntity.projectId, projectId),
				eq(projectSettingsEntity.value, id),
				inArray(projectSettingsEntity.key, Object.keys(SIGNAL_OF)),
			),
		);
	for (const { key } of settings) {
		const signal = SIGNAL_OF[key as keyof typeof SIGNAL_OF]!;
		uses.push({ signal, where: `the project's ${signal} destination` });
	}

	let entries: Awaited<ReturnType<typeof canvasPluginEntries>> | undefined;
	for (const { kind, table, column } of OWNERS) {
		const blocks = await tx
			.select({ type: blocksEntity.type, data: blocksEntity.data, name: table.name })
			.from(blocksEntity)
			.innerJoin(table, eq(table.id, column))
			.where(
				and(
					eq(table.projectId, projectId),
					// plugin types hold a `/`; the id must appear in its data at all
					sql`strpos(${blocksEntity.type}, '/') > 0`,
					sql`strpos(${blocksEntity.data}::text, ${id}) > 0`,
				),
			);
		if (!blocks.length) continue;
		entries ??= await canvasPluginEntries(projectId, tx as DbTransactionType);
		for (const block of blocks) {
			const entry = entries[block.type!];
			const data = (block.data ?? {}) as Record<string, unknown>;
			for (const [name, param] of Object.entries(entry?.params ?? {})) {
				if (param.type !== "integration" || data[name] !== id) continue;
				for (const signal of param.tags ?? [])
					if ((OTLP_SIGNALS as readonly string[]).includes(signal))
						uses.push({ signal, where: `${entry!.label} in ${kind} "${block.name}"` });
			}
		}
	}
	return uses;
}

/**
 * Refuses an observability config that turns off a signal the project still
 * sends to this integration, naming where; data would otherwise stop quietly.
 */
export async function assertSignalsInUse(
	projectId: string,
	id: string,
	configs: unknown[],
	tx: DbTransactionType,
) {
	const off = (signal: string) => configs.some((config) => !signalOn(config, signal));
	if (!OTLP_SIGNALS.some(off)) return;
	const blocked = (await signalUsage(projectId, id, tx)).filter((use) => off(use.signal));
	if (!blocked.length) return;
	const lines = blocked.map((use) => `${use.signal}: ${use.where}`);
	throw new BadRequestError(
		`Can't turn off a signal that is in use. Pick another destination first (${lines.join("; ")}).`,
	);
}
