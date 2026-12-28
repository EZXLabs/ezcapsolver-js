/**
 * A reader for JSON5, the JavaScript literal syntax a challenge page writes its
 * options in: unquoted keys, single-quoted strings, hexadecimal numbers,
 * comments and trailing commas.
 *
 * The options travel on to the service as compact JSON, written exactly as the
 * reference flow's `json.dumps(separators=(",", ":"), allow_nan=False)` writes
 * them: keys in source order, every character outside printable ASCII escaped
 * as `\uXXXX`, integers in decimal and other numbers in Python's shortest
 * repr. Parsing into plain objects would move integer-like keys to the front
 * and forget whether a number was written as an integer, so this reads the
 * text itself.
 *
 * A challenge page assigns its options as an object literal inside a script,
 * with more code after it. The reference flow's `json5.parse(script,
 * consume_trailing=False)` stops where the object ends; {@link objectEnd}
 * finds that end first, so the reader only takes the object.
 *
 * @module
 */

/** How deeply arrays and objects may nest, so a hostile page cannot exhaust the stack. */
const MAX_DEPTH = 512;

/** JSON5 whitespace. */
const SPACE = /^[\t\n\v\f\r \u00a0\u2028\u2029\ufeff\p{Space_Separator}]$/u;
/** A character that can start an identifier name. */
const IDENTIFIER_START = /^[$_\p{Letter}\p{Letter_Number}]$/u;
/** A character that can continue an identifier name. */
const IDENTIFIER_PART =
  /^[$_\p{Letter}\p{Letter_Number}\p{Nonspacing_Mark}\p{Spacing_Mark}\p{Decimal_Number}\p{Connector_Punctuation}\u200c\u200d]$/u;
/** Characters that end a line comment. */
const LINE_TERMINATORS: ReadonlySet<string> = new Set(["\n", "\r", "\u2028", "\u2029"]);
/** The single-character escapes of a JSON5 string. */
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};
/** The short escapes Python's `json.dumps` writes. */
const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\b": "\\b",
  "\f": "\\f",
};

/** One decoded value. Objects keep their members in source order. */
export type JsonValue =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | {
      readonly kind: "number";
      /** The number as JSON writes it, or its source text when JSON cannot hold it. */
      readonly text: string;
      /** False for Infinity, NaN, or a number that overflows a float. */
      readonly finite: boolean;
    }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "array"; readonly items: readonly JsonValue[] }
  | { readonly kind: "object"; readonly members: ReadonlyMap<string, JsonValue> };

/** A text that is not one JSON5 value. */
export class Json5Error extends Error {}

/**
 * Reads `source`, which must hold exactly one JSON5 value, comments and
 * whitespace aside.
 *
 * @throws Json5Error naming what is wrong and where.
 */
export function parseJson5(source: string): JsonValue {
  const reader = new Json5Reader(source);
  reader.skipSpace();
  const value = reader.value(0);
  reader.skipSpace();
  reader.end();
  return value;
}

/**
 * Decodes a quoted JavaScript string literal into its value.
 *
 * @throws Json5Error when `literal` is not one.
 */
export function decodeString(literal: string): string {
  let value: JsonValue;
  try {
    value = parseJson5(literal);
  } catch (error) {
    throw new Json5Error(`\`${literal}\` is not a JavaScript string literal: ${messageOf(error)}`);
  }
  if (value.kind !== "string") {
    throw new Json5Error(`\`${literal}\` is not a JavaScript string literal: not a string`);
  }
  return value.value;
}

/**
 * Writes a value as compact JSON, as Python's `json.dumps` with
 * `separators=(",", ":")` and `allow_nan=False` does.
 *
 * @throws Json5Error for a number JSON cannot hold.
 */
export function compactJson(value: JsonValue): string {
  switch (value.kind) {
    case "null":
      return "null";
    case "boolean":
      return String(value.value);
    case "number":
      if (!value.finite) throw new Json5Error(`${value.text} is out of range for JSON`);
      return value.text;
    case "string":
      return asciiString(value.value);
    case "array":
      return `[${value.items.map(compactJson).join(",")}]`;
    case "object": {
      const members = [...value.members].map(
        ([key, item]) => `${asciiString(key)}:${compactJson(item)}`,
      );
      return `{${members.join(",")}}`;
    }
  }
}

/**
 * A JSON string literal with every character outside printable ASCII escaped,
 * as Python's `json.dumps` does with `ensure_ascii`. Each UTF-16 unit is
 * escaped on its own, so a character beyond the Basic Multilingual Plane goes
 * out as its surrogate pair.
 */
function asciiString(value: string): string {
  let out = '"';
  for (let index = 0; index < value.length; index++) {
    const character = value[index] as string;
    const unit = value.charCodeAt(index);
    const short = JSON_ESCAPES[character];
    if (short !== undefined) {
      out += short;
    } else if (unit >= 0x20 && unit <= 0x7e) {
      out += character;
    } else {
      out += `\\u${unit.toString(16).padStart(4, "0")}`;
    }
  }
  return `${out}"`;
}

/** Walks a JSON5 text. */
class Json5Reader {
  readonly #source: string;
  #position = 0;

  constructor(source: string) {
    this.#source = source;
  }

  /** Fails unless the whole text has been read. */
  end(): void {
    if (this.#position < this.#source.length) this.#fail("unexpected text after the value");
  }

  /** Moves past whitespace and comments. */
  skipSpace(): void {
    const source = this.#source;
    while (this.#position < source.length) {
      if (source.startsWith("//", this.#position)) {
        this.#position += 2;
        while (this.#position < source.length && !LINE_TERMINATORS.has(this.#peek())) {
          this.#position += this.#peek().length;
        }
      } else if (source.startsWith("/*", this.#position)) {
        const end = source.indexOf("*/", this.#position + 2);
        if (end < 0) this.#fail("unterminated comment");
        this.#position = end + 2;
      } else if (SPACE.test(this.#peek())) {
        this.#position += this.#peek().length;
      } else {
        return;
      }
    }
  }

  /** Reads one value, `depth` levels inside arrays and objects. */
  value(depth: number): JsonValue {
    if (depth > MAX_DEPTH) this.#fail("nested too deeply");
    const character = this.#peek();
    if (character === "{") return this.#object(depth);
    if (character === "[") return this.#array(depth);
    if (character === '"' || character === "'") return { kind: "string", value: this.#quoted() };
    if (/^[-+.0-9IN]$/.test(character)) return this.#number();
    const word = this.#identifier();
    if (word === "true" || word === "false") return { kind: "boolean", value: word === "true" };
    if (word === "null") return { kind: "null" };
    if (word !== "") this.#fail(`unexpected word ${JSON.stringify(word)}`);
    if (character === "") this.#fail("unexpected end of text");
    return this.#fail(`unexpected character ${JSON.stringify(character)}`);
  }

  /**
   * Reads an object. A repeated key keeps its first place and takes the last
   * value, as a JavaScript object literal does.
   */
  #object(depth: number): JsonValue {
    this.#position++; // {
    const members = new Map<string, JsonValue>();
    this.skipSpace();
    while (!this.#consume("}")) {
      const key = this.#key();
      this.skipSpace();
      if (!this.#consume(":")) this.#fail("expected `:` after a key");
      this.skipSpace();
      members.set(key, this.value(depth + 1));
      this.skipSpace();
      if (this.#consume("}")) break;
      if (!this.#consume(",")) this.#fail("expected `,` or `}` in an object");
      this.skipSpace();
    }
    return { kind: "object", members };
  }

  /** Reads an array. */
  #array(depth: number): JsonValue {
    this.#position++; // [
    const items: JsonValue[] = [];
    this.skipSpace();
    while (!this.#consume("]")) {
      items.push(this.value(depth + 1));
      this.skipSpace();
      if (this.#consume("]")) break;
      if (!this.#consume(",")) this.#fail("expected `,` or `]` in an array");
      this.skipSpace();
    }
    return { kind: "array", items };
  }

  /** Reads an object key: a string, or an identifier name. */
  #key(): string {
    const character = this.#peek();
    if (character === '"' || character === "'") return this.#quoted();
    const name = this.#identifierName();
    if (name === "") this.#fail("expected a key");
    return name;
  }

  /**
   * Reads a run of plain identifier characters, escapes not allowed: the
   * words `true`, `false`, `null`, `Infinity` and `NaN`.
   */
  #identifier(): string {
    const start = this.#position;
    while (IDENTIFIER_PART.test(this.#peek())) this.#position += this.#peek().length;
    return this.#source.slice(start, this.#position);
  }

  /**
   * Reads an ECMAScript identifier name, `\uXXXX` escapes included, or
   * nothing when none starts here.
   */
  #identifierName(): string {
    let name = "";
    for (;;) {
      let character = this.#peek();
      const escaped = character === "\\";
      if (escaped) {
        this.#position++;
        if (!this.#consume("u")) this.#fail("expected `u` in an identifier escape");
        character = String.fromCharCode(this.#hex(4));
      }
      const valid = (name === "" ? IDENTIFIER_START : IDENTIFIER_PART).test(character);
      if (!valid) {
        if (escaped) this.#fail("invalid character in an identifier escape");
        return name;
      }
      name += character;
      if (!escaped) this.#position += character.length;
    }
  }

  /** Reads a single- or double-quoted string. */
  #quoted(): string {
    const quote = this.#source[this.#position];
    this.#position++;
    let text = "";
    for (;;) {
      const character = this.#source[this.#position];
      if (character === undefined) this.#fail("unterminated string");
      this.#position++;
      if (character === quote) return text;
      if (character === "\n" || character === "\r") {
        this.#position--;
        this.#fail("line break in a string");
      }
      text += character === "\\" ? this.#escape() : character;
    }
  }

  /**
   * Reads the escape sequence after a backslash and returns what it stands
   * for. A `\u` escape of half a surrogate pair stays a lone unit, which the
   * next escape may complete, as in JavaScript itself.
   */
  #escape(): string {
    const character = this.#peek();
    if (character === "") this.#fail("unterminated string");
    this.#position += character.length;
    const short = SHORT_ESCAPES[character];
    if (short !== undefined) return short;
    switch (character) {
      case "0":
        if (/^[0-9]$/.test(this.#peek())) this.#fail("octal escape in a string");
        return "\0";
      case "x":
        return String.fromCharCode(this.#hex(2));
      case "u":
        return String.fromCharCode(this.#hex(4));
      case "\r":
        // A line continuation: \r\n counts as one line break.
        this.#consume("\n");
        return "";
      case "\n":
      case "\u2028":
      case "\u2029":
        // A line continuation.
        return "";
    }
    if (/^[1-9]$/.test(character)) this.#fail("octal escape in a string");
    return character;
  }

  /** Reads `digits` hexadecimal digits. */
  #hex(digits: number): number {
    const text = this.#source.slice(this.#position, this.#position + digits);
    if (text.length < digits) this.#fail("short hexadecimal escape");
    if (!/^[0-9a-fA-F]+$/.test(text)) this.#fail("invalid hexadecimal escape");
    this.#position += digits;
    return Number.parseInt(text, 16);
  }

  /**
   * Reads a number: decimal, hexadecimal, `Infinity` or `NaN`, with an
   * optional sign.
   *
   * An integer keeps its exact value, as Python's `int` does; anything else
   * is a float, written as Python's `repr` writes it.
   */
  #number(): JsonValue {
    const start = this.#position;
    const sign = this.#source[this.#position];
    const negative = sign === "-";
    if (sign === "+" || sign === "-") this.#position++;

    if (
      this.#source.startsWith("Infinity", this.#position) ||
      this.#source.startsWith("NaN", this.#position)
    ) {
      const word = this.#identifier();
      if (word !== "Infinity" && word !== "NaN")
        this.#fail(`unexpected word ${JSON.stringify(word)}`);
      return { kind: "number", text: this.#source.slice(start, this.#position), finite: false };
    }
    if (
      this.#source.startsWith("0x", this.#position) ||
      this.#source.startsWith("0X", this.#position)
    ) {
      this.#position += 2;
      const digits = this.#run(/[0-9a-fA-F]/);
      if (digits === "") this.#fail("hexadecimal number without digits");
      return this.#finishNumber(signed(BigInt(`0x${digits}`), negative), true);
    }
    return this.#decimal(start, negative);
  }

  /** Reads the digits of a decimal number whose sign, if any, is already read. */
  #decimal(start: number, negative: boolean): JsonValue {
    const integer = this.#run(/[0-9]/);
    if (integer.length > 1 && integer.startsWith("0")) this.#fail("number with a leading zero");
    let isFloat = false;
    let fraction = "";
    if (this.#consume(".")) {
      isFloat = true;
      fraction = this.#run(/[0-9]/);
    }
    if (integer === "" && fraction === "") this.#fail("number without digits");
    const exponent = this.#exponent();
    if (!isFloat && exponent === "") {
      return this.#finishNumber(signed(BigInt(integer), negative), true);
    }

    const magnitude = Number(`${integer || "0"}.${fraction}${exponent}`);
    const value = negative ? -magnitude : magnitude;
    if (!Number.isFinite(value)) {
      return this.#finishNumber(this.#source.slice(start, this.#position), false);
    }
    return this.#finishNumber(pythonFloat(value), true);
  }

  /** Reads the exponent of a number, as `e` and its digits, or `""` when it has none. */
  #exponent(): string {
    if (this.#peek() !== "e" && this.#peek() !== "E") return "";
    this.#position++;
    const mark = this.#position;
    if (this.#peek() === "+" || this.#peek() === "-") this.#position++;
    if (this.#run(/[0-9]/) === "") this.#fail("exponent without digits");
    return `e${this.#source.slice(mark, this.#position)}`;
  }

  /** Checks that the number ends here, and returns it. */
  #finishNumber(text: string, finite: boolean): JsonValue {
    const next = this.#peek();
    if (next !== "" && (next === "." || IDENTIFIER_PART.test(next))) {
      this.#fail(`unexpected character ${JSON.stringify(next)} after a number`);
    }
    return { kind: "number", text, finite };
  }

  /** Reads the characters that match `accepts`. */
  #run(accepts: RegExp): string {
    const start = this.#position;
    while (
      this.#position < this.#source.length &&
      accepts.test(this.#source[this.#position] ?? "")
    ) {
      this.#position++;
    }
    return this.#source.slice(start, this.#position);
  }

  /** Moves past `expected` when it comes next. */
  #consume(expected: string): boolean {
    if (this.#source[this.#position] !== expected) return false;
    this.#position++;
    return true;
  }

  /** The character at the current position, a whole code point, or `""` at the end. */
  #peek(): string {
    const point = this.#source.codePointAt(this.#position);
    return point === undefined ? "" : String.fromCodePoint(point);
  }

  /** Fails at the current position. */
  #fail(problem: string): never {
    throw new Json5Error(`${problem} at offset ${this.#position}`);
  }
}

/** An integer in decimal, negated when `negative`. */
function signed(value: bigint, negative: boolean): string {
  return (negative ? -value : value).toString();
}

/**
 * A float as Python's `repr` writes it: the shortest digits that read back the
 * same, in exponent form when the exponent is below -4 or at least 16, and
 * with `.0` when nothing would mark it as a float.
 */
export function pythonFloat(value: number): string {
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const [mantissa = "", exponentText = "0"] = value.toExponential().split("e");
  const exponent = Number(exponentText);
  if (exponent < -4 || exponent >= 16) {
    const digits = String(Math.abs(exponent)).padStart(2, "0");
    return `${mantissa}e${exponent < 0 ? "-" : "+"}${digits}`;
  }
  // In this range JavaScript writes the same shortest digits without an exponent.
  const fixed = String(value);
  return fixed.includes(".") ? fixed : `${fixed}.0`;
}

/** The message of a caught value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The index just past the `}` that closes the object literal `source` starts
 * with, or `undefined` when `source` does not start with `{` or the object
 * never closes.
 *
 * Braces inside string literals and comments do not count.
 */
export function objectEnd(source: string): number | undefined {
  if (!source.startsWith("{")) return undefined;
  let depth = 0;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (character === "{") {
      depth++;
    } else if (character === "}") {
      depth--;
      if (depth === 0) return index + 1;
    } else {
      const end = skippedEnd(source, index);
      if (end === undefined) return undefined;
      index = end;
    }
  }
  return undefined;
}

/**
 * The index of the last character of the string literal or comment starting
 * at `start`; `start` itself when neither starts there, and `undefined` when
 * it never ends.
 */
function skippedEnd(source: string, start: number): number | undefined {
  const character = source[start];
  if (character === "'" || character === '"') return closingQuote(source, start);
  if (source.startsWith("//", start)) {
    // A line comment runs to the end of its line.
    const end = source.indexOf("\n", start + 2);
    return end < 0 ? undefined : end;
  }
  if (source.startsWith("/*", start)) {
    // A block comment runs to its `*/`; land on the closing `/`.
    const end = source.indexOf("*/", start + 2);
    return end < 0 ? undefined : end + 1;
  }
  return start;
}

/**
 * The index of the quote that closes the string literal opened at `start`.
 *
 * A backslash escapes whatever follows it, and a CRLF as a whole: that is a
 * line continuation, which the decoder drops. A raw line break ends the
 * search, since a JavaScript string cannot hold one.
 */
function closingQuote(source: string, start: number): number | undefined {
  const quote = source[start];
  for (let index = start + 1; index < source.length; index++) {
    const character = source[index];
    if (character === "\\") {
      index += source.startsWith("\r\n", index + 1) ? 2 : 1;
    } else if (character === "\n" || character === "\r") {
      return undefined;
    } else if (character === quote) {
      return index;
    }
  }
  return undefined;
}
