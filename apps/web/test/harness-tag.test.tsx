import { render, screen } from "@testing-library/react";
import { HarnessTag } from "@/components/kz/harness-tag";
import { adaptRunDetail, adaptTemplate, emptyDirectory } from "@/lib/adapters";
import { TEMPLATES } from "@/lib/mock/fixtures";

describe("OpenCode harness tag", () => {
  it("shows 'Runs on OpenCode' only for opencode agents", () => {
    const { rerender } = render(<HarnessTag harness="opencode" />);
    expect(screen.getByText("Runs on OpenCode")).toBeInTheDocument();
    rerender(<HarnessTag harness="native" />);
    expect(screen.queryByText("Runs on OpenCode")).toBeNull();
    rerender(<HarnessTag />);
    expect(screen.queryByText("Runs on OpenCode")).toBeNull();
  });
  it("marks exactly the five agents that run on OpenCode in the catalogue", () => {
    const names = TEMPLATES.filter((t) => t.harness === "opencode").map((t) => t.name).sort();
    expect(names).toEqual(["Coder", "Competitor Analyst", "Data Analyst", "Researcher", "Simulator"]);
  });
  it("adapts harness from the API for templates and run detail", () => {
    expect(adaptTemplate({ id: "t", name: "Coder", title: "Coder", category: "engineering", harness: "opencode", hourlyRateKes: 1 } as never).harness).toBe("opencode");
    expect(adaptTemplate({ id: "t", name: "X", title: "X", category: "research", hourlyRateKes: 1 } as never).harness).toBe("native");
    const rd = adaptRunDetail({ run: { id: "r", kind: "agent", refId: "h", status: "success", createdAt: "x" }, harness: "opencode", events: [] }, emptyDirectory());
    expect(rd.harness).toBe("opencode");
  });
});
