import {
	Button,
	Checkbox,
	CustomSelect,
	Input,
	Label,
	Spinner,
	TextField,
} from "@fluxify/components";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { TbAlertTriangle } from "react-icons/tb";
import { npmVersions } from "@/lib/npmRegistry";
import { pluginsQuery } from "@/query/pluginsQuery";
import { projectPackagesQuery } from "@/query/projectPackagesQuery";
import { hint, ServerError, type TabProps } from "./AddPluginTabs";
import { InstallPlanList } from "./PluginDependencies";

function AgeWarning() {
	return (
		<p
			role="alert"
			className="flex gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
		>
			<TbAlertTriangle size={16} className="mt-0.5 shrink-0 text-warning" />
			Newly published releases have had little time to be checked. A compromised or broken version
			could be installed. Only continue if you trust the publisher.
		</p>
	);
}

/**
 * `name@x.y.z`, or a name alone to pick a version of. Resolves first: a plugin
 * that brings other plugins along lists them (name and exact version) and
 * installs only once confirmed (#899).
 */
export function NpmTab({ projectId, onAdded }: TabProps) {
	const resolve = pluginsQuery.resolveNpm.useMutation(projectId);
	const add = pluginsQuery.addNpm.useMutation(projectId);
	const days = projectPackagesQuery.list.useQuery(projectId).data?.minReleaseAgeDays ?? 7;
	const [text, setText] = useState("");
	const [skipReleaseAge, setSkipReleaseAge] = useState(false);
	/** the name whose versions were asked for, and the one picked from them */
	const [lookup, setLookup] = useState("");
	const [picked, setPicked] = useState("");

	const input = text.trim();
	const exact = input.lastIndexOf("@") > 0;
	const listing = !exact && input !== "" && input === lookup;
	const versions = useQuery({
		queryKey: ["npm-versions", lookup],
		queryFn: () => npmVersions(lookup),
		enabled: lookup !== "",
		staleTime: 60_000,
		retry: false,
	});
	// the server takes plain x.y.z only; ponytail: newest 50, older ones can be typed
	const list = (versions.data ?? []).filter((v) => /^\d+\.\d+\.\d+$/.test(v.version)).slice(0, 50);
	// the same test the server applies: no publish date counts as too new
	const cutoff = Date.now() - days * 86_400_000;
	const tooNew = list.filter((v) => days > 0 && !(Date.parse(v.time) <= cutoff));
	const blocked = new Set(skipReleaseAge ? [] : tooNew.map((v) => v.version));
	const chosen = listing && picked && !blocked.has(picked) ? `${input}@${picked}` : "";
	const spec = exact ? input : chosen;

	/** an error answers the request as it was sent; it goes once that changes */
	const edit =
		<T,>(set: (value: T) => void) =>
		(value: T) => {
			resolve.reset();
			add.reset();
			set(value);
		};

	const plan = resolve.data;
	// the request that was planned is the one installed
	const install = () => resolve.variables && add.mutate(resolve.variables, { onSuccess: onAdded });

	if (plan?.dependencies.length) {
		const count = plan.dependencies.length;
		return (
			<div className="flex flex-col gap-3">
				<p className="text-sm text-foreground">
					<span className="font-mono">
						{plan.name}@{plan.version}
					</span>{" "}
					needs {count === 1 ? "another plugin" : `${count} other plugins`}. They are installed
					first, and each waits for approval like the plugin itself:
				</p>
				<InstallPlanList steps={plan.dependencies} />
				{resolve.variables?.skipReleaseAge && <AgeWarning />}
				<ServerError error={add.error} />
				<div className="flex justify-end gap-2">
					<Button
						variant="ghost"
						onPress={() => {
							resolve.reset();
							add.reset();
						}}
					>
						Back
					</Button>
					<Button variant="primary" isPending={add.isPending} onPress={install}>
						Install
					</Button>
				</div>
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-3">
			<TextField value={text} onChange={edit(setText)}>
				<Label>Package</Label>
				<Input placeholder="@acme/fluxify-slack or @acme/fluxify-slack@1.2.0" />
			</TextField>
			<p className={hint}>
				Leave the version out to choose from a list. A version range or a tag such as latest is not
				accepted.
			</p>
			{listing && versions.isFetching && <Spinner size="sm" />}
			{listing && !versions.isFetching && !list.length && (
				<p role="alert" className="text-xs text-danger">
					Could not list versions of {input}
					{versions.error ? ` (${versions.error.message})` : ""}. Check the package name, or type
					the version after it, like {input}@1.2.0.
				</p>
			)}
			{listing && !!list.length && (
				<CustomSelect
					label="Version"
					placeholder="Choose a version"
					options={list.map((v) => ({
						value: v.version,
						label: `${v.version} · ${v.time.slice(0, 10)}${tooNew.includes(v) ? " (too new)" : ""}`,
					}))}
					disabledKeys={blocked}
					value={picked}
					onChange={edit(setPicked)}
				/>
			)}
			<Checkbox
				isSelected={skipReleaseAge}
				onChange={edit(setSkipReleaseAge)}
				label={`Skip the ${days}-day minimum release age`}
				description="For this install only, including the plugins it depends on."
			/>
			{skipReleaseAge && <AgeWarning />}
			<ServerError error={resolve.error ?? add.error} />
			{exact || listing ? (
				<Button
					variant="primary"
					className="self-end"
					isDisabled={!spec}
					isPending={resolve.isPending || add.isPending}
					onPress={() =>
						resolve.mutate(
							{ spec, skipReleaseAge },
							{
								onSuccess: (p, request) => {
									if (!p.dependencies.length) add.mutate(request, { onSuccess: onAdded });
								},
							},
						)
					}
				>
					Add
				</Button>
			) : (
				<Button
					variant="primary"
					className="self-end"
					isDisabled={!input}
					onPress={() => {
						setLookup(input);
						setPicked("");
					}}
				>
					Choose version
				</Button>
			)}
		</div>
	);
}
