/**
 * Scanning the JavaScript of a challenge page.
 *
 * A challenge page assigns its options as an object literal inside a script,
 * with more code after it. The JSON5 reader takes a complete text only, so the
 * end of the object is found here first, the same way the reference flow's
 * prefix parse stops there.
 *
 * @module
 */

/**
 * What the reference flow's patterns mean by `\s`: Unicode's White_Space
 * characters, as a character class body. JavaScript's own `\s` differs from
 * it, taking U+FEFF and leaving out U+0085.
 */
export const SPACE_CHARS =
  "\\t\\n\\v\\f\\r \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

/**
 * A single- or double-quoted JavaScript string literal, escapes and line
 * continuations included: the reference flow's `_JS_STRING`.
 */
export const JS_STRING = String.raw`'(?:\\(?:\r\n|[^])|[^'\\\r\n])*'|"(?:\\(?:\r\n|[^])|[^"\\\r\n])*"`;

/**
 * What follows a value that is only part of a larger expression: comments and
 * whitespace, then an operator, a member access, a call, or `in` /
 * `instanceof`. The reference flow's `_EXPRESSION_SUFFIX`, anchored.
 */
const EXPRESSION_SUFFIX = pattern(
  String.raw`^(?:\s|//[^\r\n]*|/\*[^]*?\*/)*(?:[.(\[?:,+*/%<>=!&|^\x60-]|\b(?:in|instanceof)\b)`,
);

/**
 * Compiles one of the page patterns, reading `\s` as {@link SPACE_CHARS}.
 *
 * The patterns are literals, and the tests compile every one.
 */
export function pattern(source: string, flags = ""): RegExp {
  return new RegExp(source.replaceAll(String.raw`\s`, `[${SPACE_CHARS}]`), flags);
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

/**
 * Whether the text after a value continues an expression, which makes the
 * value something other than a plain assignment.
 */
export function continuesExpression(rest: string): boolean {
  return EXPRESSION_SUFFIX.test(rest);
}
