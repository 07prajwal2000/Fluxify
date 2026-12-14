import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// DOM only for this file; RTL reads `document` on import, so load it after.
GlobalRegistrator.register({ url: "http://localhost:5601/" });

const { act, cleanup, render, within } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { AddMemberModal } = await import("./AddMemberModal");
const { authService } = await import("@/services/auth");

afterEach(cleanup);
afterAll(() => {
	mock.restore();
	return GlobalRegistrator.unregister();
});

test("system admins are not offered as members, and the hint says why", async () => {
	spyOn(authService, "listUsers").mockResolvedValue({
		data: [
			{ id: "u1", name: "Root Admin", email: "root@x.io", isSystemAdmin: true },
			{ id: "u2", name: "Plain User", email: "plain@x.io", isSystemAdmin: false },
		],
		pagination: { page: 1, totalPages: 1, hasNext: false },
	} as never);

	render(
		<QueryClientProvider client={new QueryClient()}>
			<AddMemberModal projectId="p1" existingMembers={[]} isOpen onOpenChange={() => {}} />
		</QueryClientProvider>,
	);
	const ui = within(document.body);
	const end = Date.now() + 3000;
	while (!ui.queryByText("Plain User") && Date.now() < end) {
		await act(() => new Promise((r) => setTimeout(r, 20)));
	}

	expect(ui.getByText("Plain User")).toBeTruthy();
	expect(ui.queryByText("Root Admin")).toBeNull();
	expect(ui.getByText(/already have access to every project/)).toBeTruthy();
});
