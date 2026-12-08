import { mockRequest } from "@/lib/mock/server";
import * as A from "@/lib/adapters";

describe("mock api keeps the real api's shapes", () => {
  beforeAll(() => { localStorage.setItem("kz_mock_auth", "1"); vi.useFakeTimers({ shouldAdvanceTime: true }); });
  it("lists are {items, nextCursor?}", async () => {
    for (const p of ["/api/v1/hires", "/api/v1/runs", "/api/v1/memory", "/api/v1/trail", "/api/v1/approvals"]) {
      const r = (await mockRequest("GET", p)) as { items: unknown[] };
      expect(Array.isArray(r.items)).toBe(true);
    }
  });
  it("trail matches §15.3 and supports kind lists, verify and reveal", async () => {
    const page = (await mockRequest("GET", "/api/v1/trail?limit=5&kind=tool.call,decision")) as { items: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(page.items.length).toBeGreaterThan(0);
    for (const e of page.items) expect(Object.keys(e).sort()).toEqual(["actor", "createdAt", "data", "hasSensitive", "hireId", "id", "kind", "runId", "seq", "summary"]);
    expect(page.items.every((e) => ["tool.call", "decision"].includes(String(e.kind)))).toBe(true);
    expect(await mockRequest("GET", "/api/v1/trail/verify")).toMatchObject({ ok: true, firstBrokenSeq: null });
    const sealed = page.items.find((e) => e.hasSensitive)!;
    const revealed = A.adaptTrailEntry(await mockRequest("GET", `/api/v1/trail/${sealed.id}?reveal=1&reason=testing%20reveal`));
    expect(revealed.sensitive).toBeTruthy();
  });
  it("memory health and invoices adapt cleanly", async () => {
    const h = A.adaptMemoryHealth(await mockRequest("GET", "/api/v1/memory/health"), A.emptyDirectory());
    expect(h.totals.active).toBeGreaterThan(0);
    expect(h.shortTerm.events).toBeGreaterThan(0);
    const inv = A.adaptInvoice(await mockRequest("POST", "/api/v1/billing/invoices/generate", { month: "2026-10" }));
    expect(inv.number).toBe("INV-2026-10");
  });
  it("invitations return a one-time token", async () => {
    expect(await mockRequest("POST", "/api/v1/invitations", { email: "x@y.co", role: "member" })).toMatchObject({ token: expect.any(String), invitation: { email: "x@y.co" } });
  });
});
