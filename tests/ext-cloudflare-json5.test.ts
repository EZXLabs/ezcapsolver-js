import { describe, expect, it } from "vitest";

import {
  compactJson,
  decodeString,
  Json5Error,
  parseJson5,
  pythonFloat,
} from "../src/ext/cloudflare/json5.js";
import { continuesExpression, JS_STRING, objectEnd } from "../src/ext/cloudflare/literal.js";

/**
 * JSON5 texts and what the reference flow writes for them:
 * `json.dumps(json5.loads(text), separators=(",", ":"), allow_nan=False)`,
 * run with Python's json5 0.17.3.
 */
const PYTHON_OUTPUT: ReadonlyArray<[source: string, compact: string]> = [
  [
    "{cvId: '3', cZone: \"example.com\", cTplC: 0,}",
    '{"cvId":"3","cZone":"example.com","cTplC":0}',
  ],
  ["{b: 1, '2': 2, a: 3, '1': 4}", '{"b":1,"2":2,"a":3,"1":4}'],
  ["{a: 1, b: 2, a: 3}", '{"a":3,"b":2}'],
  ["// lead\n{a /* in */ : [1, 2, ], /* tail */}", '{"a":[1,2]}'],
  ["[1, -1, +1, 0x1F, -0x1f, 0X10]", "[1,-1,1,31,-31,16]"],
  ["[1.5, .5, 5., 1e5, 1E-7, 1.0, -0.0, 0, -0]", "[1.5,0.5,5.0,100000.0,1e-07,1.0,-0.0,0,0]"],
  ["[12345678901234567890, -98765432109876543210]", "[12345678901234567890,-98765432109876543210]"],
  [
    "[1e16, 1e15, 123456789012345.6, 0.0001, 0.00001, 1.7976931348623157e308, 5e-324, 1e-400, -1e-400]",
    "[1e+16,1000000000000000.0,123456789012345.6,0.0001,1e-05,1.7976931348623157e+308,5e-324,0.0,-0.0]",
  ],
  ["[0.1, 0.2, 100.0, 1e22, 2.5e-5, 123e-2]", "[0.1,0.2,100.0,1e+22,2.5e-05,1.23]"],
  ["'\\n\\t\\b\\f\\v\\0\\x41\\u00e9'", '"\\n\\t\\b\\f\\u000b\\u0000A\\u00e9"'],
  ["'\\ud83d\\ude00 and \\ud800 alone'", '"\\ud83d\\ude00 and \\ud800 alone"'],
  ["'line\\\ncontinued'", '"linecontinued"'],
  ["'line\\\r\ncontinued'", '"linecontinued"'],
  ['"it\\\'s \\"quoted\\" \\/ \\q"', '"it\'s \\"quoted\\" / q"'],
  [
    "'raw \u00e9 and \ud83d\ude00 and \u007f and \u0001'",
    '"raw \\u00e9 and \\ud83d\\ude00 and \\u007f and \\u0001"',
  ],
  ["'\\u001f\\u0085\\u2028'", '"\\u001f\\u0085\\u2028"'],
  [
    "{nested: {deep: [null, true, false, {x: 'y'}]}}",
    '{"nested":{"deep":[null,true,false,{"x":"y"}]}}',
  ],
  ["{$id: 1, _x: 2, \\u0061b: 3}", '{"$id":1,"_x":2,"ab":3}'],
  ["{'a\\u0000b': 1}", '{"a\\u0000b":1}'],
  ["{\"quoted key\": 'v', 'single': \"d\"}", '{"quoted key":"v","single":"d"}'],
  ["[]", "[]"],
  ["{}", "{}"],
  ["[0xFFFFFFFFFFFFFFFFFF]", "[4722366482869645213695]"],
];

/** JSON5 texts the reference flow refuses, to read or to write back. */
const PYTHON_REFUSES: readonly string[] = [
  "01",
  "'\\1'",
  "'\\01'",
  "'unterminated",
  "/* open",
  "{a:1} x",
  "Infinity",
  "-Infinity",
  "NaN",
  "1e400",
  "{a: Infinity}",
  "[1,,2]",
  "{a 1}",
  "nul",
  "truth",
  "0x",
  "1e",
  "1.2.3",
  "'a\nb'",
  "{1a: 2}",
];

/** Reads a JSON5 text and writes it back as compact JSON. */
function compactOf(source: string): string {
  return compactJson(parseJson5(source));
}

describe("the JSON5 reader", () => {
  it.each(PYTHON_OUTPUT)("writes %j back as the reference flow does", (source, compact) => {
    expect(compactOf(source)).toBe(compact);
  });

  it.each(PYTHON_REFUSES)("refuses %j, as the reference flow does", (source) => {
    expect(() => compactOf(source)).toThrow(Json5Error);
  });

  it("keeps the source order of keys a plain object would move", () => {
    // A plain object puts integer-like keys first; the reference flow's dict
    // keeps them where the page wrote them.
    expect(compactOf("{zeta: 'z', '10': 1, alpha: \"a\", '2': 2}")).toBe(
      '{"zeta":"z","10":1,"alpha":"a","2":2}',
    );
  });

  it("bounds how deeply values nest", () => {
    expect(compactOf(`${"[".repeat(512)}${"]".repeat(512)}`)).toHaveLength(1024);
    expect(() => parseJson5(`${"[".repeat(514)}${"]".repeat(514)}`)).toThrow(/nested too deeply/);
  });

  it("names where a text goes wrong", () => {
    expect(() => parseJson5("{a: 1,, }")).toThrow(/at offset 6/);
  });

  it("writes floats as Python's repr does", () => {
    for (const [value, repr] of [
      [0.1, "0.1"],
      [1e16, "1e+16"],
      [1.5e-7, "1.5e-07"],
      [-2.5e-5, "-2.5e-05"],
      [1e15, "1000000000000000.0"],
      [123.0, "123.0"],
      [-0, "-0.0"],
      [1e100, "1e+100"],
    ] as const) {
      expect(pythonFloat(value), String(value)).toBe(repr);
    }
  });
});

describe("decoding a JavaScript string literal", () => {
  it("reads either quote and every escape", () => {
    expect(decodeString(String.raw`'/cdn-cgi/\x41\u00e9'`)).toBe("/cdn-cgi/A\u00e9");
    expect(decodeString(String.raw`"\/?__cf_chl_rt_tk=rt123"`)).toBe("/?__cf_chl_rt_tk=rt123");
  });

  it("refuses what is not a string literal, naming it", () => {
    expect(() => decodeString("42")).toThrow(/`42` is not a JavaScript string literal/);
    expect(() => decodeString("'open")).toThrow(Json5Error);
  });
});

describe("scanning a challenge page's script", () => {
  it("finds the end of an object past braces inside strings and comments", () => {
    const source = "{a: '}', b: \"{\", /* } */ c: 1, // }\n d: 2} tail";
    expect(source.slice(0, objectEnd(source))).toBe(
      "{a: '}', b: \"{\", /* } */ c: 1, // }\n d: 2}",
    );
  });

  it("skips an escaped quote", () => {
    const source = String.raw`{a: 'it\'s }'} tail`;
    expect(source.slice(0, objectEnd(source))).toBe(String.raw`{a: 'it\'s }'}`);
  });

  it("skips a line continuation over any line break, CRLF included", () => {
    for (const lineBreak of ["\n", "\r", "\r\n"]) {
      const source = `{a: 'x\\${lineBreak}}'} tail`;
      expect(source.slice(0, objectEnd(source)), JSON.stringify(lineBreak)).toBe(
        `{a: 'x\\${lineBreak}}'}`,
      );
    }
    // A raw line break still ends the string.
    expect(objectEnd("{a: 'x\r\n'}")).toBeUndefined();
  });

  it("finds no end for what is not a closed object", () => {
    for (const source of ["{a: 'x'", "{a: 'x}", "not an object", "{a: 'x\n'}", "{// open"]) {
      expect(objectEnd(source), source).toBeUndefined();
    }
  });

  it("tells an object followed by an operator from a plain assignment", () => {
    for (const rest of [" .foo", "\n// c\n+ 1", " in x", "/* c */ ? a : b", "instanceof y"]) {
      expect(continuesExpression(rest), rest).toBe(true);
    }
    for (const rest of [";var a", "\n", "", " instant", " index", "\ufeff+ 1"]) {
      expect(continuesExpression(rest), rest).toBe(false);
    }
    // U+0085 is white space to the reference flow, though not to JavaScript.
    expect(continuesExpression("\u0085+ 1")).toBe(true);
  });

  it("matches one whole string literal", () => {
    const literal = new RegExp(`^(?:${JS_STRING})`);
    expect(literal.exec(String.raw`'a\'b' + 'c'`)?.[0]).toBe(String.raw`'a\'b'`);
    expect(literal.exec('"a\\\r\nb" tail')?.[0]).toBe('"a\\\r\nb"');
    expect(literal.exec("'open\nline'")).toBeNull();
  });
});
