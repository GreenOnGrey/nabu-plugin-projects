import { describe, expect, it } from "vitest";
import { projectTitle, projectsPath } from "./lib";

describe("project helpers", () => {
  it("returns a display title", () => {
    expect(projectTitle({ name: "  Квартальный отчёт " })).toBe("Квартальный отчёт");
    expect(projectTitle({ name: "   " })).toBe("Без названия");
  });

  it("builds the generic plugin route", () => {
    expect(projectsPath("42")).toBe("/plugins/projects/42");
  });
});
