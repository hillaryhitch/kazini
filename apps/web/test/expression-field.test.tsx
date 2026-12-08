import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { ExpressionField } from "@/components/kz/expression-field";
import { expressionErrors, tokenize, validateExpression } from "@/lib/expressions";

function Harness({ initial = "" }: { initial?: string }) {
  const [v, setV] = useState(initial);
  return <ExpressionField aria-label="URL" value={v} onChange={setV} nodeNames={["Fetch page", "Summarise"]} />;
}

describe("expression helpers", () => {
  it("accepts path access and rejects operators, calls and unknown roots", () => {
    expect(validateExpression("$json.amount").ok).toBe(true);
    expect(validateExpression('$node["Fetch page"].json.body.title').ok).toBe(true);
    expect(validateExpression("$trigger.body.items[0]").ok).toBe(true);
    expect(validateExpression("$now").ok).toBe(true);
    expect(validateExpression("$json.a + 1")).toMatchObject({ ok: false });
    expect(validateExpression("process.env.SECRET")).toMatchObject({ ok: false });
    expect(validateExpression("$node.Fetch.json")).toMatchObject({ ok: false, error: expect.stringContaining('$node["') });
  });
  it("tokenizes text and expressions and flags unclosed braces", () => {
    const segs = tokenize("Hi {{ $json.name }}!");
    expect(segs.map((s) => s.kind)).toEqual(["text", "expr", "text"]);
    expect(expressionErrors("{{ $json.name")).toHaveLength(1);
  });
});

describe("<ExpressionField>", () => {
  it("marks invalid expressions and describes the error", () => {
    render(<Harness initial="https://x.co/{{ $json.a * 2 }}" />);
    const input = screen.getByRole("combobox", { name: "URL" });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input.getAttribute("aria-describedby")).toBeTruthy();
  });
  it("suggests roots and node names inside {{ and inserts the chosen one", () => {
    render(<Harness />);
    const input = screen.getByRole("combobox", { name: "URL" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "{{ $no" } });
    input.setSelectionRange(6, 6);
    fireEvent.select(input);
    fireEvent.keyUp(input, { key: "o" });
    const list = screen.getByRole("listbox", { name: "Expression suggestions" });
    expect(list).toHaveTextContent('$node["Fetch page"]');
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toMatch(/^\{\{ \$(node|now)/);
    expect(input.value).toContain("}}");
  });
});
