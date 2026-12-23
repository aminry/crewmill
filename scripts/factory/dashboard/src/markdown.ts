/**
 * Safe Markdown renderer for dashboard ask cards.
 *
 * Security invariants (issue #444):
 * - Zero raw HTML pass-through: every character of source text is escaped.
 * - Links ONLY to `https://github.com/` (validated by `safeGithubUrl`).
 * - Zero `<img>` tags, zero `style` attributes, zero `id` attributes.
 * - Linear-time scanning with bounded input and nesting depth (no ReDoS).
 */
import { safeGithubUrl } from '../../ask-links.ts';

const MAX_INPUT = 65_536;
const MAX_BLOCKQUOTE_DEPTH = 4;
const MAX_INLINE_DEPTH = 8;

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char]!);
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HR = /^ {0,3}(?:---+|\*\*\*+|___+)[ \t]*$/;
const UL_ITEM = /^ {0,3}[-*+][ \t]+(.*)$/;
const OL_ITEM = /^ {0,3}\d+\.[ \t]+(.*)$/;
const TABLE_SEP = /^\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?$/;
const SINGLE_COL_SEP = /^\|[ \t]*:?-{3,}:?[ \t]*\|$/;
const WORD_CHAR = /[A-Za-z0-9_]/;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
    } else if (ch === '\\' && trimmed[i + 1] === '|' && !inCode) {
      current += '|';
      i += 1;
    } else if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = lines[index]!.trim();
  const sep = lines[index + 1]!.trim();
  if (!header.includes('|')) return false;
  return TABLE_SEP.test(sep) || SINGLE_COL_SEP.test(sep);
}

/**
 * Precompute matching `]` for every `[` and `)` for every `(` in one O(N) pass,
 * skipping backslash-escaped characters, so link/image lookups are O(1).
 */
function matchDelimiters(text: string): {
  bracketEnd: Int32Array;
  parenEnd: Int32Array;
} {
  const bracketEnd = new Int32Array(text.length).fill(-1);
  const parenEnd = new Int32Array(text.length).fill(-1);
  const brackets: number[] = [];
  const parens: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === '[') brackets.push(i);
    else if (ch === ']' && brackets.length) bracketEnd[brackets.pop()!] = i;
    else if (ch === '(') parens.push(i);
    else if (ch === ')' && parens.length) parenEnd[parens.pop()!] = i;
  }
  return { bracketEnd, parenEnd };
}

function findClosingDelimiter(
  text: string,
  from: number,
  delimiter: string,
  wordBounded = false,
): number {
  let index = from;
  while (index < text.length) {
    const found = text.indexOf(delimiter, index);
    if (found < 0) return -1;
    if (found > from && text[found - 1] !== ' ') {
      if (!wordBounded) return found;
      const after = text[found + delimiter.length];
      if (!after || !WORD_CHAR.test(after)) return found;
    }
    index = found + 1;
  }
  return -1;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let opens = 0;
  let closes = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '(') opens += 1;
    else if (ch === ')') closes += 1;
  }
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if ('.,;:!?\'"'.includes(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' && closes > opens) {
      closes -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
}

function renderInline(text: string, allowLinks = true, depth = 0): string {
  if (depth >= MAX_INLINE_DEPTH) return esc(text);
  const delimiters = text.includes('[') ? matchDelimiters(text) : null;
  const failedTickLengths = new Set<number>();
  const noClose = {
    '**': false,
    '~~': false,
    '*': false,
    _: false,
  };
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // Backslash escape for ASCII punctuation.
    if (
      ch === '\\' &&
      i + 1 < text.length &&
      /[\\`*_{}[\]()#+\-.!~|<>]/.test(text[i + 1]!)
    ) {
      out += esc(text[i + 1]!);
      i += 2;
      continue;
    }

    // Inline code span: `code` or ``code``.
    if (ch === '`') {
      let ticks = 1;
      while (text[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      if (!failedTickLengths.has(ticks)) {
        const close = text.indexOf(delim, i + ticks);
        if (close > i + ticks) {
          const inner = text.slice(i + ticks, close);
          const trimmed =
            inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ')
              ? inner.slice(1, -1)
              : inner;
          out += `<code>${esc(trimmed)}</code>`;
          i = close + ticks;
          continue;
        }
        failedTickLengths.add(ticks);
      }
      out += esc(delim);
      i += ticks;
      continue;
    }

    // Markdown image: never emit <img>; render alt text safely.
    if (ch === '!' && text[i + 1] === '[' && delimiters) {
      const closeBracket = delimiters.bracketEnd[i + 1]!;
      if (closeBracket > 0 && text[closeBracket + 1] === '(') {
        const closeParen = delimiters.parenEnd[closeBracket + 1]!;
        if (closeParen > 0) {
          const alt = text.slice(i + 2, closeBracket);
          out += esc(alt);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Markdown link: [label](url) -> anchor ONLY if url is https://github.com/...
    if (ch === '[' && delimiters) {
      const closeBracket = delimiters.bracketEnd[i]!;
      if (closeBracket > 0 && text[closeBracket + 1] === '(') {
        const closeParen = delimiters.parenEnd[closeBracket + 1]!;
        if (closeParen > 0) {
          const label = text.slice(i + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen).trim();
          const urlPart = rawUrl.split(/\s+/)[0] ?? '';
          const safe = allowLinks ? safeGithubUrl(urlPart) : null;
          const labelHtml = renderInline(label, false, depth + 1);
          out += safe
            ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`
            : labelHtml;
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bare https://github.com/ URL (case-insensitive scheme/host).
    if (
      allowLinks &&
      (ch === 'h' || ch === 'H') &&
      text.slice(i, i + 19).toLowerCase() === 'https://github.com/'
    ) {
      let end = i;
      while (end < text.length && !/[\s<>"'`[\]]/.test(text[end]!)) end += 1;
      const candidate = trimTrailingUrlPunctuation(text.slice(i, end));
      const safe = safeGithubUrl(candidate);
      if (safe) {
        out += `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer">${esc(candidate)}</a>`;
        i += candidate.length;
        continue;
      }
    }

    // Bold: **text**
    if (
      ch === '*' &&
      text[i + 1] === '*' &&
      text[i + 2] &&
      text[i + 2] !== ' ' &&
      !noClose['**']
    ) {
      const close = findClosingDelimiter(text, i + 2, '**');
      if (close > i + 2) {
        out += `<strong>${renderInline(text.slice(i + 2, close), allowLinks, depth + 1)}</strong>`;
        i = close + 2;
        continue;
      }
      noClose['**'] = true;
    }

    // Strikethrough: ~~text~~
    if (
      ch === '~' &&
      text[i + 1] === '~' &&
      text[i + 2] &&
      text[i + 2] !== ' ' &&
      !noClose['~~']
    ) {
      const close = findClosingDelimiter(text, i + 2, '~~');
      if (close > i + 2) {
        out += `<del>${renderInline(text.slice(i + 2, close), allowLinks, depth + 1)}</del>`;
        i = close + 2;
        continue;
      }
      noClose['~~'] = true;
    }

    // Italic: *text*
    if (
      ch === '*' &&
      text[i + 1] &&
      text[i + 1] !== '*' &&
      text[i + 1] !== ' ' &&
      !noClose['*']
    ) {
      const close = findClosingDelimiter(text, i + 1, '*');
      if (close > i + 1) {
        out += `<em>${renderInline(text.slice(i + 1, close), allowLinks, depth + 1)}</em>`;
        i = close + 1;
        continue;
      }
      noClose['*'] = true;
    }

    // Italic: _text_ (word-bounded so snake_case_identifiers stay intact)
    if (
      ch === '_' &&
      (i === 0 || !WORD_CHAR.test(text[i - 1]!)) &&
      text[i + 1] &&
      text[i + 1] !== '_' &&
      text[i + 1] !== ' ' &&
      !noClose._
    ) {
      const close = findClosingDelimiter(text, i + 1, '_', true);
      if (close > i + 1) {
        out += `<em>${renderInline(text.slice(i + 1, close), allowLinks, depth + 1)}</em>`;
        i = close + 1;
        continue;
      }
      noClose._ = true;
    }

    out += esc(ch);
    i += 1;
  }
  return out;
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]!;
  return (
    !line.trim() ||
    FENCE.test(line) ||
    HEADING.test(line) ||
    HR.test(line) ||
    /^ {0,3}>/.test(line) ||
    UL_ITEM.test(line) ||
    OL_ITEM.test(line) ||
    isTableStart(lines, index)
  );
}

function renderBlocks(lines: string[], depth: number): string {
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block.
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const char = marker[0]!;
      const closing = new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closing.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(`<pre><code>${esc(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Heading (#..###### -> h4..h6, since the card title is h3).
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const tag = level <= 2 ? 'h4' : level === 3 ? 'h5' : 'h6';
      blocks.push(`<${tag}>${renderInline(heading[2]!)}</${tag}>`);
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (HR.test(line)) {
      blocks.push('<hr>');
      i += 1;
      continue;
    }

    // Blockquote.
    if (/^ {0,3}>/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i]!)) {
        quoted.push(lines[i]!.replace(/^ {0,3}> ?/, ''));
        i += 1;
      }
      const inner =
        depth < MAX_BLOCKQUOTE_DEPTH
          ? renderBlocks(quoted, depth + 1)
          : `<p>${quoted.map((l) => renderInline(l)).join('<br>')}</p>`;
      blocks.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // GFM table.
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]!);
      i += 2;
      const rows: string[][] = [];
      while (
        i < lines.length &&
        lines[i]!.trim() &&
        lines[i]!.includes('|') &&
        !FENCE.test(lines[i]!)
      ) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      const headHtml = `<thead><tr>${headers.map((cell) => `<th>${renderInline(cell)}</th>`).join('')}</tr></thead>`;
      const bodyHtml = rows.length
        ? `<tbody>${rows
            .map(
              (row) =>
                `<tr>${headers.map((_, col) => `<td>${renderInline(row[col] ?? '')}</td>`).join('')}</tr>`,
            )
            .join('')}</tbody>`
        : '';
      blocks.push(
        `<div class="md-table-wrap"><table>${headHtml}${bodyHtml}</table></div>`,
      );
      continue;
    }

    // Unordered or ordered list.
    const ulMatch = UL_ITEM.exec(line);
    const olMatch = ulMatch ? null : OL_ITEM.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const pattern = ordered ? OL_ITEM : UL_ITEM;
      const items: string[] = [];
      while (i < lines.length) {
        const match = pattern.exec(lines[i]!);
        if (!match) break;
        const parts = [match[1]!];
        i += 1;
        while (
          i < lines.length &&
          lines[i]!.trim() &&
          !isBlockStart(lines, i)
        ) {
          parts.push(lines[i]!.trim());
          i += 1;
        }
        items.push(
          `<li>${parts.map((part) => renderInline(part)).join('<br>')}</li>`,
        );
      }
      const tag = ordered ? 'ol' : 'ul';
      blocks.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    // Paragraph.
    const para: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      para.push(lines[i]!);
      i += 1;
    }
    blocks.push(
      `<p>${para.map((part) => renderInline(part)).join('<br>')}</p>`,
    );
  }
  return blocks.join('');
}

/** Render untrusted Markdown into safe HTML (no raw HTML, GitHub links only). */
export function renderMarkdown(source: string): string {
  if (!source) return '';
  const normalized = source
    .slice(0, MAX_INPUT)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  return renderBlocks(normalized.split('\n'), 0);
}
