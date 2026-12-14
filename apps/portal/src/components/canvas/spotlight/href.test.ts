import { expect, test } from "bun:test";
import { pagePath } from "./href";

test("fills the params of a route pattern", () => {
	expect(pagePath("/$projectId/canvas/$routeId", { projectId: "p1", routeId: "r1" })).toBe(
		"/p1/canvas/r1",
	);
	expect(pagePath("/")).toBe("/");
});

test("appends a query string, encoded", () => {
	expect(
		pagePath("/$projectId/integrations/new", { projectId: "p1" }, { group: "db", variant: "a b" }),
	).toBe("/p1/integrations/new?group=db&variant=a+b");
});
