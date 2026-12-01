// Strict YAML frontmatter splitter and subset parser using node: built-ins only.
// Preserves exact regex escapes, quotes, and # characters in quoted scalars,
// and fails loud on tabs, duplicate keys, or unsupported YAML constructs.

export function splitFrontmatter(
  raw: string,
  file: string,
): { frontmatter: string; body: string } {
  const text = raw.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n") && text !== "---") {
    throw new Error(`${file}: missing YAML frontmatter`);
  }
  const rest = text.slice(4);
  if (rest === "---" || rest.startsWith("---\n")) {
    return {
      frontmatter: "",
      body: rest.slice(rest.startsWith("---\n") ? 4 : 3),
    };
  }
  const endIdx = rest.indexOf("\n---");
  if (endIdx === -1) {
    throw new Error(`${file}: unterminated YAML frontmatter`);
  }
  const after = rest.slice(endIdx + 4);
  if (after !== "" && !after.startsWith("\n")) {
    throw new Error(`${file}: invalid closing frontmatter fence`);
  }
  return {
    frontmatter: rest.slice(0, endIdx),
    body: after.startsWith("\n") ? after.slice(1) : "",
  };
}

function stripInlineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
    } else if (inDouble) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else {
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function parseSingleQuoted(
  src: string,
  start: number,
  ctx: string,
): { value: string; next: number } {
  let out = "";
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "'") {
      if (src[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, next: i + 1 };
    }
    out += ch;
    i++;
  }
  throw new Error(`${ctx}: unterminated single-quoted string`);
}

function parseDoubleQuoted(
  src: string,
  start: number,
  ctx: string,
): { value: string; next: number } {
  let out = "";
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === "\\") {
      const esc = src[i + 1];
      if (esc === undefined) {
        throw new Error(`${ctx}: unterminated double-quoted string`);
      }
      if (esc === '"' || esc === "\\" || esc === "/") out += esc;
      else if (esc === "b") out += "\b";
      else if (esc === "f") out += "\f";
      else if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "u") {
        const hex = src.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new Error(`${ctx}: invalid \\u escape in double-quoted string`);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        continue;
      } else {
        throw new Error(`${ctx}: unsupported escape \\${esc}`);
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  throw new Error(`${ctx}: unterminated double-quoted string`);
}

function parsePlainScalar(raw: string, ctx: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
  if (/^[&*!|>]/.test(s)) {
    throw new Error(`${ctx}: unsupported YAML construct '${s}'`);
  }
  return s;
}

function skipWs(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  return i;
}

function parseInlineValue(
  src: string,
  start: number,
  ctx: string,
  stopChars: string,
): { value: unknown; next: number } {
  const i = skipWs(src, start);
  if (i >= src.length) return { value: null, next: i };
  const ch = src[i]!;
  if (ch === "'") return parseSingleQuoted(src, i, ctx);
  if (ch === '"') return parseDoubleQuoted(src, i, ctx);
  if (ch === "[") return parseFlowSeq(src, i, ctx);
  if (ch === "{") return parseFlowMap(src, i, ctx);

  let end = i;
  while (end < src.length && !stopChars.includes(src[end]!)) end++;
  return { value: parsePlainScalar(src.slice(i, end), ctx), next: end };
}

function parseFlowSeq(
  src: string,
  start: number,
  ctx: string,
): { value: unknown[]; next: number } {
  const items: unknown[] = [];
  let i = skipWs(src, start + 1);
  if (i < src.length && src[i] === "]") return { value: items, next: i + 1 };
  while (i < src.length) {
    const item = parseInlineValue(src, i, ctx, ",]");
    items.push(item.value);
    i = skipWs(src, item.next);
    if (src[i] === ",") {
      i = skipWs(src, i + 1);
      if (src[i] === "]") return { value: items, next: i + 1 };
      continue;
    }
    if (src[i] === "]") return { value: items, next: i + 1 };
    throw new Error(`${ctx}: expected ',' or ']' in flow sequence`);
  }
  throw new Error(`${ctx}: unterminated flow sequence`);
}

function parseFlowKey(
  src: string,
  start: number,
  ctx: string,
): { key: string; next: number } {
  const i = skipWs(src, start);
  const ch = src[i];
  if (ch === "'") {
    const q = parseSingleQuoted(src, i, ctx);
    return { key: q.value, next: q.next };
  }
  if (ch === '"') {
    const q = parseDoubleQuoted(src, i, ctx);
    return { key: q.value, next: q.next };
  }
  const colon = src.indexOf(":", i);
  if (colon === -1) throw new Error(`${ctx}: expected ':' in flow mapping`);
  const key = src.slice(i, colon).trim();
  if (!key || /[,{}\[\]]/.test(key)) {
    throw new Error(`${ctx}: invalid key in flow mapping`);
  }
  return { key, next: colon };
}

function parseFlowMap(
  src: string,
  start: number,
  ctx: string,
): { value: Record<string, unknown>; next: number } {
  const out: Record<string, unknown> = {};
  let i = skipWs(src, start + 1);
  if (i < src.length && src[i] === "}") return { value: out, next: i + 1 };
  while (i < src.length) {
    const k = parseFlowKey(src, i, ctx);
    if (Object.hasOwn(out, k.key)) {
      throw new Error(`${ctx}: duplicate key '${k.key}'`);
    }
    i = skipWs(src, k.next);
    if (src[i] !== ":") {
      throw new Error(`${ctx}: expected ':' after key '${k.key}'`);
    }
    const val = parseInlineValue(src, i + 1, ctx, ",}");
    out[k.key] = val.value;
    i = skipWs(src, val.next);
    if (src[i] === ",") {
      i = skipWs(src, i + 1);
      if (src[i] === "}") return { value: out, next: i + 1 };
      continue;
    }
    if (src[i] === "}") return { value: out, next: i + 1 };
    throw new Error(`${ctx}: expected ',' or '}' in flow mapping`);
  }
  throw new Error(`${ctx}: unterminated flow mapping`);
}

function parseCompleteInline(raw: string, ctx: string): unknown {
  const parsed = parseInlineValue(raw, 0, ctx, "");
  const rest = raw.slice(parsed.next).trim();
  if (rest !== "") {
    throw new Error(`${ctx}: unexpected trailing content '${rest}'`);
  }
  return parsed.value;
}

type Line = { num: number; indent: number; content: string };

function tokenizeLines(text: string, file: string): Line[] {
  const out: Line[] = [];
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    if (raw.includes("\t") && /^\s*\t/.test(raw)) {
      throw new Error(`${file}:${i + 1}: tab indentation is not allowed`);
    }
    const clean = stripInlineComment(raw);
    const trimmedEnd = clean.trimEnd();
    const indent = trimmedEnd.length - trimmedEnd.trimStart().length;
    const content = trimmedEnd.slice(indent);
    if (content === "") continue;
    out.push({ num: i + 1, indent, content });
  }
  return out;
}

function findColon(content: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (content[i + 1] === "'") i++;
        else inSingle = false;
      }
    } else if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
    } else {
      if (ch === "'") inSingle = true;
      else if (ch === '"') inDouble = true;
      else if (
        ch === ":" && (i + 1 === content.length || content[i + 1] === " ")
      ) {
        return i;
      }
    }
  }
  return -1;
}

function parseKeyToken(rawKey: string, ctx: string): string {
  const s = rawKey.trim();
  if (s.startsWith("'")) {
    const q = parseSingleQuoted(s, 0, ctx);
    if (s.slice(q.next).trim() !== "") throw new Error(`${ctx}: invalid key`);
    return q.value;
  }
  if (s.startsWith('"')) {
    const q = parseDoubleQuoted(s, 0, ctx);
    if (s.slice(q.next).trim() !== "") throw new Error(`${ctx}: invalid key`);
    return q.value;
  }
  if (!s) throw new Error(`${ctx}: empty YAML key`);
  return s;
}

function parseBlockSeq(
  lines: Line[],
  idx: number,
  expectedIndent: number,
  file: string,
): { value: unknown[]; next: number } {
  const out: unknown[] = [];
  let i = idx;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.indent < expectedIndent) break;
    if (l.indent > expectedIndent) {
      throw new Error(`${file}:${l.num}: unexpected indentation`);
    }
    if (!l.content.startsWith("- ") && l.content !== "-") {
      break;
    }
    const ctx = `${file}:${l.num}`;
    const rest = l.content.slice(1).trim();
    if (rest === "") {
      throw new Error(`${ctx}: nested block sequence items are not supported`);
    }
    out.push(parseCompleteInline(rest, ctx));
    i++;
  }
  return { value: out, next: i };
}

function parseBlockMap(
  lines: Line[],
  idx: number,
  expectedIndent: number,
  file: string,
): { value: Record<string, unknown>; next: number } {
  const out: Record<string, unknown> = {};
  let i = idx;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.indent < expectedIndent) break;
    if (l.indent > expectedIndent) {
      throw new Error(`${file}:${l.num}: unexpected indentation`);
    }
    const ctx = `${file}:${l.num}`;
    if (l.content.startsWith("- ") || l.content === "-") {
      throw new Error(`${ctx}: unexpected sequence item inside mapping`);
    }
    const colon = findColon(l.content);
    if (colon === -1) {
      throw new Error(`${ctx}: expected 'key: value' mapping entry`);
    }
    const key = parseKeyToken(l.content.slice(0, colon), ctx);
    if (Object.hasOwn(out, key)) {
      throw new Error(`${ctx}: duplicate key '${key}'`);
    }
    const rest = l.content.slice(colon + 1).trim();
    if (rest !== "") {
      out[key] = parseCompleteInline(rest, ctx);
      i++;
      continue;
    }
    const nextLine = lines[i + 1];
    if (!nextLine || nextLine.indent <= l.indent) {
      out[key] = null;
      i++;
      continue;
    }
    if (nextLine.content.startsWith("- ") || nextLine.content === "-") {
      const seq = parseBlockSeq(lines, i + 1, nextLine.indent, file);
      out[key] = seq.value;
      i = seq.next;
    } else {
      const sub = parseBlockMap(lines, i + 1, nextLine.indent, file);
      out[key] = sub.value;
      i = sub.next;
    }
  }
  return { value: out, next: i };
}

export function parseYaml(text: string, file: string): Record<string, unknown> {
  const lines = tokenizeLines(text, file);
  if (lines.length === 0) return {};
  const first = lines[0]!;
  if (first.indent !== 0) {
    throw new Error(`${file}:${first.num}: top-level keys cannot be indented`);
  }
  const res = parseBlockMap(lines, 0, 0, file);
  if (res.next !== lines.length) {
    const extra = lines[res.next]!;
    throw new Error(`${file}:${extra.num}: unexpected content`);
  }
  return res.value;
}
