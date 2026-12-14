import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// DOM only for this file; RTL reads `document` on import, so load it after.
GlobalRegistrator.register({ url: "http://localhost:5601/" });

const { act, cleanup, fireEvent, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { NpmTab } = await import("./NpmTab");
const { pluginsService } = await import("@/services/plugins");
const { projectPackagesService } = await import("@/services/projectPackages");
const { plugin } = await import("./fixtures");

const resolveNpm = spyOn(pluginsService, "resolveNpm");
const addNpm = spyOn(pluginsService, "addNpm");
const packages = spyOn(projectPackagesService, "list");
const registry = spyOn(globalThis, "fetch");

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const NAME = "@acme/sales";

async function until<T>(check: () => T, timeout = 2000): Promise<T> {
	const end = Date.now() + timeout;
	for (;;) {
		try {
			return check();
		} catch (e) {
			if (Date.now() > end) throw e;
			await act(() => new Promise((r) => setTimeout(r, 20)));
		}
	}
}

const text = () => document.body.textContent ?? "";
const find = <T extends Element>(selector: string, label: string) =>
	until(() => {
		const found = [...document.querySelectorAll(selector)].find((e) =>
			e.textContent?.includes(label),
		);
		if (!found) throw new Error(`no ${selector} ${label}`);
		return found as unknown as T;
	});
const click = async (selector: string, label: string) => {
	const el = await find<HTMLElement>(selector, label);
	await act(async () => void fireEvent.click(el));
};
const type = (value: string) =>
	act(async () => {
		fireEvent.change(document.querySelector("input") as HTMLInputElement, { target: { value } });
	});
const skipBox = () => document.querySelector('input[type="checkbox"]') as HTMLInputElement;
const openVersions = async () => {
	await type(NAME);
	await click("button", "Choose version");
	await click("button", "Choose a version");
	await find('[role="option"]', "1.1.0");
};

beforeEach(() => {
	resolveNpm.mockReset();
	addNpm.mockReset();
	resolveNpm.mockResolvedValue({ dependencies: [] } as never);
	addNpm.mockResolvedValue(plugin({ name: "acme/sales" }));
	packages.mockResolvedValue({ minReleaseAgeDays: 7 } as never);
	registry.mockImplementation((async () =>
		Response.json({
			versions: { "1.0.0": {}, "1.1.0": {}, "2.0.0-beta.1": {} },
			time: { "1.0.0": daysAgo(30), "1.1.0": daysAgo(1), "2.0.0-beta.1": daysAgo(30) },
		})) as never);
});
afterEach(cleanup);
afterAll(() => {
	mock.restore();
	GlobalRegistrator.unregister();
});

const open = async () => {
	const onAdded = mock();
	render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<NpmTab projectId="p1" onAdded={onAdded} />
		</QueryClientProvider>,
	);
	await act(async () => {});
	return onAdded;
};

test("a name alone lists stable versions, and a young one cannot be picked", async () => {
	await open();
	expect(skipBox().checked).toBe(false);
	await openVersions();
	const young = await find<HTMLElement>('[role="option"]', "1.1.0");
	expect(young.textContent).toContain("(too new)");
	expect(young.getAttribute("aria-disabled")).toBe("true");
	expect(text()).not.toContain("2.0.0-beta.1");
	await click('[role="option"]', "1.0.0");
	await click("button", "Add");
	await until(() => expect(addNpm).toHaveBeenCalled());
	expect(addNpm).toHaveBeenCalledWith("p1", { spec: `${NAME}@1.0.0`, skipReleaseAge: false });
});

test("skipping the release age warns, and sends the flag with the young version", async () => {
	const onAdded = await open();
	expect(text()).toContain("Skip the 7-day minimum release age");
	expect(text()).not.toContain("trust the publisher");
	await act(async () => void fireEvent.click(skipBox()));
	expect(text()).toContain("trust the publisher");
	await openVersions();
	await click('[role="option"]', "1.1.0");
	await click("button", "Add");
	await until(() => expect(onAdded).toHaveBeenCalled());
	const request = { spec: `${NAME}@1.1.0`, skipReleaseAge: true };
	expect(resolveNpm).toHaveBeenCalledWith("p1", request);
	expect(addNpm).toHaveBeenCalledWith("p1", request);
});

test("when the versions cannot be listed, the version can be typed", async () => {
	registry.mockImplementation((async () => new Response(null, { status: 404 })) as never);
	await open();
	await type(NAME);
	await click("button", "Choose version");
	await until(() => expect(text()).toContain("npm lookup failed: 404"));
	await type(`${NAME}@1.2.0`);
	await click("button", "Add");
	await until(() => expect(addNpm).toHaveBeenCalled());
	expect(addNpm).toHaveBeenCalledWith("p1", { spec: `${NAME}@1.2.0`, skipReleaseAge: false });
});

test("a refusal goes away once the request changes", async () => {
	resolveNpm.mockRejectedValue(new Error("published less than 7 days ago"));
	await open();
	await type(`${NAME}@1.1.0`);
	await click("button", "Add");
	await until(() => expect(text()).toContain("published less than"));
	await act(async () => void fireEvent.click(skipBox()));
	await until(() => expect(text()).not.toContain("published less than"));
});
