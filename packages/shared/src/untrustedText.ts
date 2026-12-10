// FILE: untrustedText.ts
// Purpose: Cleans text that reaches an agent from outside the user's own hands (bridges,
// webhooks, messages from other agents, GitHub) before it is placed in a prompt.
//
// Three things are handled:
//   1. Invisible and reordering characters that let an attacker hide or rearrange text:
//      bidi embeddings/overrides/isolates, Unicode tag characters, zero-width spaces,
//      control characters, stacked variation selectors and runs of joiners.
//   2. Envelope markers: a `<synara_host_context>`-style tag inside external text, in plain
//      ASCII or disguised with homoglyphs, fullwidth forms, invisible characters or
//      combining marks, is neutralized by escaping its opening angle bracket as `&lt;`.
//   3. Wrapping: `wrapUntrustedText` puts the cleaned text in an `<untrusted_text>` envelope
//      whose body cannot close or forge it.
//
// Legitimate text survives: emoji ZWJ sequences, keycaps, skin tones, subdivision flags,
// a single variation selector after a base character, and ZWJ/ZWNJ used inside words.

export const UNTRUSTED_TEXT_TAG = "untrusted_text";

/**
 * Envelope tag names the host uses to frame model input. Compared after folding, where
 * `-` and `_` are equivalent. Any name starting with a prefix in
 * `RESERVED_ENVELOPE_TAG_PREFIXES` is reserved as well.
 */
export const RESERVED_ENVELOPE_TAG_NAMES: ReadonlySet<string> = new Set([
  UNTRUSTED_TEXT_TAG,
  "attached_files",
  "attached_images",
  "collaboration_mode",
  "command_args",
  "command_message",
  "command_name",
  "end_child_result",
  "file_comments",
  "function_calls",
  "function_results",
  "functions",
  "hub_context",
  "hub_threads",
  "mentioned_connectors",
  "mentioned_thread_context",
  "pasted_content",
  "pasted_text",
  "project_folders",
  "proposed_plan",
  "sidechat_boundary",
  "sidechat_context",
  "system",
  "system_reminder",
  "task_notification",
  "task_result",
  "terminal_context",
  "thread_context",
  "tool_result",
  "user_instructions",
]);

export const RESERVED_ENVELOPE_TAG_PREFIXES: readonly string[] = ["synara_", "antml:"];

export interface UntrustedTextOptions {
  /** Extra envelope tag names to neutralize, in addition to the built-in set. */
  readonly reservedTagNames?: Iterable<string>;
}

export interface WrapUntrustedTextOptions extends UntrustedTextOptions {
  /** Short label for where the text came from, e.g. `discord`, `webhook`, `github`. */
  readonly source: string;
}

// ---------------------------------------------------------------------------------------
// Character classes
// ---------------------------------------------------------------------------------------

const ZWNJ = 0x200c;
const ZWJ = 0x200d;
const BLACK_FLAG = 0x1f3f4;
const TAG_CANCEL = 0xe007f;
const MAX_SUBDIVISION_TAG_LENGTH = 7;
const MIN_SUBDIVISION_TAG_LENGTH = 3;

function isBidiControl(cp: number): boolean {
  // LRE, RLE, PDF, LRO, RLO and LRI, RLI, FSI, PDI. LRM/RLM/ALM are kept: they cannot
  // reorder text by themselves and appear in ordinary right-to-left writing.
  return (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
}

function isTagCharacter(cp: number): boolean {
  return cp >= 0xe0000 && cp <= 0xe007f;
}

function isSubdivisionTagSpec(cp: number): boolean {
  return (cp >= 0xe0030 && cp <= 0xe0039) || (cp >= 0xe0061 && cp <= 0xe007a);
}

function isVariationSelector(cp: number): boolean {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

function isDisallowedControl(cp: number): boolean {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return false;
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

function isStrippedInvisible(cp: number): boolean {
  return (
    cp === 0x00ad || // soft hyphen
    cp === 0x034f || // combining grapheme joiner
    cp === 0x115f ||
    cp === 0x1160 || // Hangul choseong/jungseong fillers
    cp === 0x17b4 ||
    cp === 0x17b5 || // Khmer inherent vowels
    cp === 0x180e || // Mongolian vowel separator
    cp === 0x200b || // zero width space
    (cp >= 0x2060 && cp <= 0x2064) || // word joiner, invisible operators
    (cp >= 0x206a && cp <= 0x206f) || // deprecated format characters
    cp === 0x3164 || // Hangul filler
    cp === 0xfeff || // zero width no-break space / BOM
    cp === 0xffa0 || // halfwidth Hangul filler
    (cp >= 0xfff9 && cp <= 0xfffb) || // interlinear annotation
    (cp >= 0x1bca0 && cp <= 0x1bca3) || // shorthand format controls
    (cp >= 0x1d173 && cp <= 0x1d17a) // musical symbol format controls
  );
}

function isSurrogate(cp: number): boolean {
  return cp >= 0xd800 && cp <= 0xdfff;
}

function isJoiner(cp: number): boolean {
  return cp === ZWJ || cp === ZWNJ;
}

// ---------------------------------------------------------------------------------------
// Invisible-character stripping
// ---------------------------------------------------------------------------------------

/**
 * Length of a valid emoji subdivision flag tag run starting at `start` (just after the
 * black flag), including the cancel tag, or 0 when the run is not a valid flag.
 */
function subdivisionTagRunLength(codePoints: readonly number[], start: number): number {
  let index = start;
  while (index < codePoints.length && isSubdivisionTagSpec(codePoints[index]!)) {
    index += 1;
  }
  const specLength = index - start;
  if (
    specLength < MIN_SUBDIVISION_TAG_LENGTH ||
    specLength > MAX_SUBDIVISION_TAG_LENGTH ||
    codePoints[index] !== TAG_CANCEL
  ) {
    return 0;
  }
  return specLength + 1;
}

/**
 * Removes characters that hide or reorder text without changing what a reader sees:
 * bidi embeddings/overrides/isolates, tag characters (outside a valid subdivision flag),
 * zero-width and filler characters, C0/C1 controls (tab, LF and CR are kept), stacked
 * variation selectors and repeated joiners. Lone surrogates become U+FFFD and the line
 * and paragraph separators become `\n`.
 */
export function stripInvisibleCharacters(text: string): string {
  const codePoints = Array.from(text, (char) => char.codePointAt(0)!);
  const kept: number[] = [];
  for (let index = 0; index < codePoints.length; index += 1) {
    const cp = codePoints[index]!;
    const previous = kept.length > 0 ? kept[kept.length - 1]! : undefined;

    if (cp === BLACK_FLAG) {
      kept.push(cp);
      const runLength = subdivisionTagRunLength(codePoints, index + 1);
      for (let offset = 1; offset <= runLength; offset += 1) {
        kept.push(codePoints[index + offset]!);
      }
      index += runLength;
      continue;
    }
    if (isSurrogate(cp)) {
      kept.push(0xfffd);
      continue;
    }
    if (cp === 0x2028 || cp === 0x2029) {
      kept.push(0x0a);
      continue;
    }
    if (
      isBidiControl(cp) ||
      isTagCharacter(cp) ||
      isDisallowedControl(cp) ||
      isStrippedInvisible(cp)
    ) {
      continue;
    }
    if (isVariationSelector(cp)) {
      // One selector after a visible base is legitimate (emoji presentation, ideographic
      // variants). Stacks of selectors are a known way to smuggle bytes.
      if (previous === undefined || isVariationSelector(previous) || isJoiner(previous)) {
        continue;
      }
      kept.push(cp);
      continue;
    }
    if (isJoiner(cp)) {
      if (previous === undefined || isJoiner(previous)) continue;
      kept.push(cp);
      continue;
    }
    kept.push(cp);
  }
  return fromCodePoints(kept);
}

// String.fromCodePoint(...hugeArray) overflows the call stack on long inputs.
const CODE_POINT_CHUNK = 8_192;

function fromCodePoints(codePoints: readonly number[]): string {
  let text = "";
  for (let start = 0; start < codePoints.length; start += CODE_POINT_CHUNK) {
    text += String.fromCodePoint(...codePoints.slice(start, start + CODE_POINT_CHUNK));
  }
  return text;
}

// ---------------------------------------------------------------------------------------
// Envelope marker neutralization
// ---------------------------------------------------------------------------------------

const OPEN_ANGLE_VARIANTS = new Set([
  0x3c, // <
  0x02c2, // ˂
  0x1438, // ᐸ
  0x2039, // ‹
  0x2329, // 〈
  0x276e, // ❮
  0x27e8, // ⟨
  0x3008, // 〈
  0xfe64, // ﹤
  0xff1c, // ＜
]);

const CLOSE_ANGLE_VARIANTS = new Set([
  0x3e, // >
  0x02c3, // ˃
  0x1433, // ᐳ
  0x203a, // ›
  0x232a, // 〉
  0x276f, // ❯
  0x27e9, // ⟩
  0x3009, // 〉
  0xfe65, // ﹥
  0xff1e, // ＞
]);

const SLASH_VARIANTS = new Set([
  0x2f, // /
  0x2044, // ⁄
  0x2215, // ∕
  0x2571, // ╱
  0x29f8, // ⧸
  0xff0f, // ／
]);

// Characters a reader would take for an ASCII name character, grouped by that character.
// Matched before lowercasing so uppercase Greek/Cyrillic forms map to the letter they
// resemble (Η → h, while η → n).
const LOOKALIKES_BY_ASCII: Readonly<Record<string, string>> = {
  a: "АаΑαɑ",
  b: "ВвьΒβꞵ",
  c: "Ссϲ",
  d: "ԁ",
  e: "ЕеёΕε",
  g: "ɡ",
  h: "ҺһНнΗհ",
  i: "ІіїΙιıɩ",
  j: "Јјϳȷ",
  k: "КкΚκ",
  l: "Ӏӏ",
  m: "МмΜ",
  n: "пΝηո",
  o: "ОоΟοօ",
  p: "РрΡρ",
  q: "ԛ",
  r: "г",
  s: "Ѕѕ",
  t: "ТтΤτ",
  u: "υս",
  v: "ѵν",
  w: "Ԝԝω",
  x: "ХхΧχ",
  y: "УуΥγ",
  z: "Ζ",
  "-": "\u2010\u2011\u2012\u2013\u2014\u2212",
  _: "\u02cd",
};

const HOMOGLYPHS: ReadonlyMap<string, string> = new Map(
  Object.entries(LOOKALIKES_BY_ASCII).flatMap(([ascii, lookalikes]) =>
    Array.from(lookalikes, (lookalike) => [lookalike, ascii] as const),
  ),
);

const NAME_CHAR = /^[a-z0-9_:-]$/;
const HORIZONTAL_SPACE = /^[\t \u00A0\u2000-\u200A\u202F\u205F\u3000]$/u;
const COMBINING_MARK = /^\p{M}$/u;
const FORMAT_CHARACTER = /^\p{Cf}$/u;

/** Characters skipped while reading a tag name: they render as nothing or as a mark. */
function isIgnorableInMarker(char: string): boolean {
  return FORMAT_CHARACTER.test(char) || COMBINING_MARK.test(char);
}

/**
 * Folds one character to the ASCII name characters a reader would see, or returns null
 * when the character cannot be part of a tag name.
 */
function foldNameCharacter(char: string): string | null {
  let folded = "";
  for (const part of char.normalize("NFKC")) {
    const mapped = (HOMOGLYPHS.get(part) ?? part).toLowerCase();
    if (!NAME_CHAR.test(mapped)) return null;
    folded += mapped;
  }
  return folded.length > 0 ? folded : null;
}

/** Folds a tag name for comparison: homoglyphs to ASCII, lowercase, `-` equals `_`. */
export function foldEnvelopeTagName(name: string): string {
  let folded = "";
  for (const char of name) {
    if (isIgnorableInMarker(char)) continue;
    const part = foldNameCharacter(char);
    if (part !== null) folded += part;
  }
  return folded.replaceAll("-", "_");
}

function isClosingOrSpace(char: string | undefined): boolean {
  if (char === undefined) return true;
  const cp = char.codePointAt(0)!;
  return (
    CLOSE_ANGLE_VARIANTS.has(cp) ||
    SLASH_VARIANTS.has(cp) ||
    HORIZONTAL_SPACE.test(char) ||
    char === "\n" ||
    char === "\r"
  );
}

/**
 * Reads the tag name after an opening angle at `openIndex`. Returns the folded name, or
 * null when no name-shaped token followed by a tag boundary is there.
 */
function readMarkerName(chars: readonly string[], openIndex: number): string | null {
  let index = openIndex + 1;
  const skipSpaceAndIgnorables = () => {
    while (
      index < chars.length &&
      (isIgnorableInMarker(chars[index]!) || HORIZONTAL_SPACE.test(chars[index]!))
    ) {
      index += 1;
    }
  };
  skipSpaceAndIgnorables();
  if (index < chars.length && SLASH_VARIANTS.has(chars[index]!.codePointAt(0)!)) {
    index += 1;
    skipSpaceAndIgnorables();
  }
  let name = "";
  while (index < chars.length) {
    const char = chars[index]!;
    if (isIgnorableInMarker(char)) {
      index += 1;
      continue;
    }
    const folded = foldNameCharacter(char);
    if (folded === null) break;
    name += folded;
    index += 1;
  }
  if (name.length === 0 || !isClosingOrSpace(chars[index])) return null;
  return name.replaceAll("-", "_");
}

function buildReservedMatcher(extra: Iterable<string> | undefined): (name: string) => boolean {
  const names = new Set(RESERVED_ENVELOPE_TAG_NAMES);
  if (extra) {
    for (const name of extra) names.add(foldEnvelopeTagName(name));
  }
  return (name) =>
    names.has(name) || RESERVED_ENVELOPE_TAG_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Escapes the opening angle of every reserved envelope tag (`<synara_host_context>`,
 * `</untrusted_text>`, and disguised forms of them) as `&lt;`, so external text cannot
 * open, close or forge a host envelope. Other angle brackets are left untouched.
 */
export function neutralizeEnvelopeMarkers(text: string, options?: UntrustedTextOptions): string {
  const chars = Array.from(text);
  const isReserved = buildReservedMatcher(options?.reservedTagNames);
  let output = "";
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    if (OPEN_ANGLE_VARIANTS.has(char.codePointAt(0)!)) {
      const name = readMarkerName(chars, index);
      if (name !== null && isReserved(name)) {
        output += "&lt;";
        continue;
      }
    }
    output += char;
  }
  return output;
}

// ---------------------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------------------

/** Strips hiding characters, then neutralizes envelope markers. */
export function sanitizeUntrustedText(text: string, options?: UntrustedTextOptions): string {
  return neutralizeEnvelopeMarkers(stripInvisibleCharacters(text), options);
}

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\r\n\t]+/g, " ");
}

/**
 * Sanitizes external text and wraps it in an `<untrusted_text source="…">` envelope.
 * The body cannot close the envelope or forge another host envelope.
 */
export function wrapUntrustedText(text: string, options: WrapUntrustedTextOptions): string {
  const source = escapeAttribute(stripInvisibleCharacters(options.source).trim()) || "unknown";
  const body = sanitizeUntrustedText(text, options);
  return `<${UNTRUSTED_TEXT_TAG} source="${source}">\n${body}\n</${UNTRUSTED_TEXT_TAG}>`;
}
