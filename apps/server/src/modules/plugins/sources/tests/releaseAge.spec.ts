import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import * as repository from "../../repository";
import { pluginTgz, VERSION } from "./tarball";

// The release age rule and the one request that may skip it: the registry is a
// stand-in `fetch`, the project's plugins an empty list.
const tgz = pluginTgz();
const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(tgz).digest("base64")}`;

beforeAll(() => {
	spyOn(repository, "listPluginRows").mockResolvedValue([]);
	spyOn(globalThis, "fetch").mockImplementation((async (input: unknown) => {
		const url = String(input);
		if (url.endsWith("/fluxify.json")) return Response.json({ name: "acme/echo" });
		if (url.endsWith(".tgz")) return new Response(tgz as BodyInit);
		// published just now, so younger than the default 7 days
		return Response.json({
			time: { [VERSION]: new Date().toISOString() },
			versions: { [VERSION]: { dist: { tarball: "https://registry.test/echo.tgz", integrity } } },
		});
	}) as typeof fetch);
});
afterAll(() => mock.restore());

const { registerNpmVersion } = await import("../npm");
const { planDependencies } = await import("../dependencies");

const sales = {
	name: "acme/sales",
	dependencies: [{ name: "@acme/echo", plugin: "acme/echo", range: "^2026.0.0" }],
};

describe("minimum release age", () => {
	it("refuses a young plugin unless the request skips the rule", async () => {
		await expect(registerNpmVersion("p", "@acme/echo", VERSION)).rejects.toThrow("less than 7 days ago");
		const { manifest } = await registerNpmVersion("p", "@acme/echo", VERSION, true);
		expect(manifest.name).toBe("acme/echo");
	});

	it("applies the same choice to dependency versions", async () => {
		await expect(planDependencies("p", sales)).rejects.toThrow();
		expect(await planDependencies("p", sales, true)).toMatchObject([
			{ name: "@acme/echo", version: VERSION },
		]);
	});
});
