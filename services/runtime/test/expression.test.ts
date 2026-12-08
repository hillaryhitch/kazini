import { describe, expect, it } from "vitest";
import { evaluateExpression, resolveDeep, resolveTemplate } from "../src/workflow/expression.js";

const scope = {
  $json: { name: "amina", amount: 1500, tags: ["vip", "nairobi"], nested: { a: [{ b: 42 }] } },
  $node: { "Fetch Users": { json: { users: [{ id: "u1" }, { id: "u2" }] } } },
  $trigger: { body: { x: "hello" } },
  $input: { json: {}, all: [] },
  $loop: null,
};

describe("expression evaluator", () => {
  it("resolves paths, indexes, $node and $trigger", () => {
    expect(resolveTemplate("{{ $json.name }}", scope)).toBe("amina");
    expect(resolveTemplate("{{ $json.nested.a[0].b }}", scope)).toBe(42);
    expect(resolveTemplate('{{ $node["Fetch Users"].json.users[1].id }}', scope)).toBe("u2");
    expect(resolveTemplate("{{ $trigger.body.x }}", scope)).toBe("hello");
    expect(resolveTemplate("{{ $json.tags[-1] }}", scope)).toBe("nairobi");
    expect(resolveTemplate("Hi {{ $json.name.toUpperCase() }}, you owe {{ $json.amount }}", scope)).toBe("Hi AMINA, you owe 1500");
    expect(resolveTemplate("{{ $json.missing?.deep }}", scope)).toBeUndefined();
  });

  it("supports helpers, operators and ternaries", () => {
    expect(evaluateExpression("$json.amount > 1000 && includes($json.tags, 'vip')", scope)).toBe(true);
    expect(evaluateExpression("length($json.tags)", scope)).toBe(2);
    expect(evaluateExpression("$json.tags.length", scope)).toBe(2);
    expect(evaluateExpression("json($json.nested)", scope)).toBe('{"a":[{"b":42}]}');
    expect(evaluateExpression("$json.amount >= 2000 ? 'big' : 'small'", scope)).toBe("small");
    expect(evaluateExpression("$json.nope ?? 'fallback'", scope)).toBe("fallback");
    expect(evaluateExpression("join($json.tags, '|')", scope)).toBe("vip|nairobi");
    expect(evaluateExpression("round($json.amount / 7, 2)", scope)).toBe(214.29);
    expect(resolveDeep({ a: "{{ $json.amount }}", b: ["{{ $json.name }}"] }, scope)).toEqual({ a: 1500, b: ["amina"] });
  });

  it("blocks prototype access and constructor escapes", () => {
    const attacks = [
      "$json.__proto__",
      "$json.constructor",
      '$json["constructor"]["constructor"]("return process")()',
      "$json.name.constructor",
      "$json.tags.constructor.prototype",
      '$json["__proto__"]["polluted"]',
      "$json.toString()",
      "constructor",
      "this",
      "process.env",
      "globalThis",
      "require('fs')",
      "Function('return 1')()",
      "eval('1')",
      "$json.name.valueOf",
      "''.constructor.constructor('return process')()",
      "[].constructor",
      "$json.tags['constructor']",
    ];
    for (const a of attacks) {
      let result: unknown;
      try {
        result = evaluateExpression(a, scope);
      } catch {
        continue; // blocked
      }
      expect(typeof result === "function" || (result && typeof result === "object" && !Array.isArray(result) && result !== scope.$json)).toBe(false);
      expect(result).toBeUndefined();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("does not let JSON data with a __proto__ key pollute or read prototypes", () => {
    const data = JSON.parse('{"__proto__": {"admin": true}, "ok": 1}');
    expect(evaluateExpression("$json.ok", { $json: data })).toBe(1);
    expect(() => evaluateExpression("$json.__proto__.admin", { $json: data })).toThrow();
    expect(evaluateExpression("$json.admin", { $json: data })).toBeUndefined();
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it("only allows whitelisted functions and bounds input", () => {
    expect(() => evaluateExpression("setTimeout(1)", scope)).toThrow(/not allowed/);
    expect(() => evaluateExpression("$json.name.repeat(1e9)", scope)).toThrow(/not allowed/);
    expect(() => evaluateExpression("x".repeat(5000), scope)).toThrow(/too long/);
    expect(() => evaluateExpression("(".repeat(200) + "1" + ")".repeat(200), scope)).toThrow(/nested/);
    expect(() => evaluateExpression("$unknown", scope)).toThrow(/unknown variable/);
  });
});
