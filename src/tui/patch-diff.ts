import { diffWordsWithSpace } from "diff";
import { getLanguageFromPath, highlightCode, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { FilePatch } from "../diff-engine.ts";
import { messages, type Language } from "../language.ts";
import { displayText, emphasisBgAnsi, fit, safeBg, safeBgAnsi, safeFgAnsi } from "./text.ts";

export const VIRTUAL_MIN_LINES = 3000;
export const VIRTUAL_CHUNK_LINES = 128;
const CONTEXT_LINES = 3;
const MAX_UNFOLDED_CONTEXT_LINES = 12;
const MAX_HIGHLIGHT_LINES = 2500;
const MAX_HIGHLIGHT_CHARS = 250_000;
const MAX_INTRALINE_CHARS = 2000;
export type DiffView = "unified" | "split";

interface GraphemeMetrics {
  offsets: number[];
  widths: number[];
}
interface SyntaxSpan {
  start: number;
  end: number;
  ansi: string;
}
type Span = readonly [number, number];

interface Line {
  sign: " " | "+" | "-" | "\\";
  text: string;
  oldLine?: number;
  newLine?: number;
  metrics?: GraphemeMetrics;
  emphasis?: readonly Span[];
  syntax?: readonly SyntaxSpan[];
}
type Row = { header: string; metrics?: GraphemeMetrics } | { left?: Line; right?: Line };
const isContext = (row: Row | undefined) => row && !("header" in row) && row.left?.sign === " ";
const isChange = (row: Row | undefined) => row && !("header" in row) && (row.left?.sign === "-" || row.right?.sign === "+");

interface WrappedText {
  text: string;
  width: number;
  count: number;
  starts?: number[];
}
interface WrappedRow {
  source: Row;
  start: number;
  height: number;
  left: WrappedText;
  right?: WrappedText;
  fold?: { start: number; count: number };
}
interface RenderPalette {
  theme: Theme;
  dimAnsi: string;
  addedFg: string;
  removedFg: string;
  contextFg: string;
  addedBg: string;
  removedBg: string;
  addedEmphasisBg: string;
  removedEmphasisBg: string;
  borderAnsi: string;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ASCII_ONLY = /^[\x20-\x7e]*$/;
const SGR_RE = /\x1b\[([0-9;]*)m/g;

function measureGraphemes(text: string): GraphemeMetrics {
  const offsets: number[] = [];
  const widths: number[] = [];
  for (const { segment, index } of graphemes.segment(text)) {
    offsets.push(index);
    widths.push(visibleWidth(segment));
  }
  return { offsets, widths };
}

/** Word wrapping trims code whitespace; keep graphemes and every space instead. */
function wrap(text: string, width: number, metrics?: GraphemeMetrics): WrappedText {
  width = Math.max(1, width);
  if (ASCII_ONLY.test(text)) return { text, width, count: Math.max(1, Math.ceil(text.length / width)) };
  const resolved = metrics ?? measureGraphemes(text);
  const starts = [0];
  let used = 0;
  for (let i = 0; i < resolved.offsets.length; i++) {
    const cells = resolved.widths[i]!;
    if (used > 0 && used + cells > width) {
      starts.push(resolved.offsets[i]!);
      used = 0;
    }
    used += cells;
  }
  return { text, width, starts, count: starts.length };
}

function wrapLine(line: Line, width: number): WrappedText {
  if (!ASCII_ONLY.test(line.text) && !line.metrics) line.metrics = measureGraphemes(line.text);
  return wrap(line.text, width, line.metrics);
}

const partStart = (text: WrappedText, part: number) => text.starts?.[part] ?? part * text.width;
const partEnd = (text: WrappedText, part: number) => part + 1 < text.count ? partStart(text, part + 1) : text.text.length;
const partText = (text: WrappedText, part: number) => text.text.slice(partStart(text, part), partEnd(text, part));

/** Compute word-level emphasis spans for a paired deletion/addition line. */
function computeIntraLineEmphasis(oldLine: Line, newLine: Line): void {
  if (oldLine.text === newLine.text) return;
  if (oldLine.text.length + newLine.text.length > MAX_INTRALINE_CHARS) return;
  const parts = diffWordsWithSpace(oldLine.text, newLine.text);
  const countNonSpace = (s: string) => s.replace(/\s+/g, "").length;

  // Group consecutive removed/added pieces into change chunks separated by unchanged segments.
  type Chunk =
    | { kind: "same"; text: string; nonSpace: number; oldStart: number; oldEnd: number; newStart: number; newEnd: number }
    | { kind: "change"; oldStart: number; oldEnd: number; newStart: number; newEnd: number };
  const chunks: Chunk[] = [];
  let oldPos = 0;
  let newPos = 0;
  let oldNonSpace = 0;
  let newNonSpace = 0;

  for (const part of parts) {
    const len = part.value.length;
    const ns = countNonSpace(part.value);
    if (part.removed || part.added) {
      const prev = chunks.at(-1);
      const chunk: Extract<Chunk, { kind: "change" }> = prev?.kind === "change"
        ? prev
        : { kind: "change", oldStart: oldPos, oldEnd: oldPos, newStart: newPos, newEnd: newPos };
      if (prev?.kind !== "change") chunks.push(chunk);
      if (part.removed) {
        oldPos += len;
        chunk.oldEnd = oldPos;
        oldNonSpace += ns;
      } else {
        newPos += len;
        chunk.newEnd = newPos;
        newNonSpace += ns;
      }
    } else {
      chunks.push({ kind: "same", text: part.value, nonSpace: ns, oldStart: oldPos, oldEnd: oldPos + len, newStart: newPos, newEnd: newPos + len });
      oldPos += len;
      newPos += len;
      oldNonSpace += ns;
      newNonSpace += ns;
    }
  }

  // Coalesce tiny interior unchanged islands (<= 2 non-space chars, e.g. stray CJK chars or punctuation)
  // between two edits so rewritten prose never turns into patchy checkerboard highlights.
  const merged: Chunk[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const cur = chunks[i]!;
    const prev = merged.at(-1);
    const next = chunks[i + 1];
    if (cur.kind === "same" && prev?.kind === "change" && next?.kind === "change" && cur.nonSpace <= 2) {
      prev.oldEnd = next.oldEnd;
      prev.newEnd = next.newEnd;
      i++;
      continue;
    }
    merged.push(cur);
  }

  let meaningfulCommon = 0;
  const oldSpans: Span[] = [];
  const newSpans: Span[] = [];
  const pushTrimmed = (target: Span[], text: string, start: number, end: number) => {
    if (start >= end) return;
    let s = start;
    let e = end;
    while (s < e && text[s] === " ") s++;
    while (e > s && text[e - 1] === " ") e--;
    if (s < e) target.push([s, e]);
    else target.push([start, end]); // Pure whitespace edit.
  };

  for (const chunk of merged) {
    if (chunk.kind === "same") {
      meaningfulCommon += chunk.nonSpace;
    } else {
      pushTrimmed(oldSpans, oldLine.text, chunk.oldStart, chunk.oldEnd);
      pushTrimmed(newSpans, newLine.text, chunk.newStart, chunk.newEnd);
    }
  }

  // Only emphasize focused in-place edits; skip full-line rewrites and noisy fragmented diffs.
  const maxNonSpace = Math.max(oldNonSpace, newNonSpace);
  if (maxNonSpace === 0) return;
  const similarity = meaningfulCommon / maxNonSpace;
  if (meaningfulCommon < 3 || similarity < 0.45) return;
  const maxSpans = Math.max(oldSpans.length, newSpans.length);
  if (maxSpans > 4 && similarity < 0.7) return;
  if (oldSpans.length) oldLine.emphasis = oldSpans;
  if (newSpans.length) newLine.emphasis = newSpans;
}

/** Extract foreground/attribute ANSI spans aligned to plain text offsets. */
function parseSyntaxSpans(highlighted: string, expectedPlain: string): SyntaxSpan[] | undefined {
  const spans: SyntaxSpan[] = [];
  let plain = "";
  let pos = 0;
  let activeFg = "";
  let bold = false;
  let italic = false;
  let underline = false;
  let lastIndex = 0;
  const currentAnsi = () => {
    let out = activeFg;
    if (bold) out += "\x1b[1m";
    if (italic) out += "\x1b[3m";
    if (underline) out += "\x1b[4m";
    return out;
  };
  SGR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SGR_RE.exec(highlighted)) !== null) {
    if (match.index > lastIndex) {
      const chunk = highlighted.slice(lastIndex, match.index);
      const ansi = currentAnsi();
      if (ansi && chunk.length > 0) spans.push({ start: pos, end: pos + chunk.length, ansi });
      plain += chunk;
      pos += chunk.length;
    }
    const codes = (match[1] ?? "").split(";").map((v) => v === "" ? 0 : Number(v));
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!;
      if (c === 0) { activeFg = ""; bold = false; italic = false; underline = false; }
      else if (c === 1) bold = true;
      else if (c === 3) italic = true;
      else if (c === 4) underline = true;
      else if (c === 22) bold = false;
      else if (c === 23) italic = false;
      else if (c === 24) underline = false;
      else if (c === 39) activeFg = "";
      else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) activeFg = `\x1b[${c}m`;
      else if (c === 38) {
        if (codes[i + 1] === 5 && codes[i + 2] !== undefined) {
          activeFg = `\x1b[38;5;${codes[i + 2]}m`;
          i += 2;
        } else if (codes[i + 1] === 2 && codes[i + 4] !== undefined) {
          activeFg = `\x1b[38;2;${codes[i + 2]};${codes[i + 3]};${codes[i + 4]}m`;
          i += 4;
        }
      }
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < highlighted.length) {
    const chunk = highlighted.slice(lastIndex);
    const ansi = currentAnsi();
    if (ansi && chunk.length > 0) spans.push({ start: pos, end: pos + chunk.length, ansi });
    plain += chunk;
  }
  return plain === expectedPlain ? spans : undefined;
}

/** Paint a character slice combining optional syntax fg spans and intra-line emphasis spans. */
function renderStyledSlice(
  line: Line,
  sliceStart: number,
  sliceEnd: number,
  baseFg: string,
  baseBg: string,
  emphasisBg: string,
): string {
  const slice = line.text.slice(sliceStart, sliceEnd);
  const syntax = line.syntax;
  const emphasis = line.emphasis;
  const hasSyntax = syntax !== undefined;
  const hasEmphasis = emphasis !== undefined && emphasis.length > 0;
  if (!hasSyntax && !hasEmphasis) return baseFg ? `${baseFg}${slice}\x1b[39m` : slice;
  if (hasSyntax && syntax.length === 0 && !hasEmphasis) return slice;

  const points = new Set<number>([sliceStart, sliceEnd]);
  if (hasSyntax) {
    for (const s of syntax) {
      if (s.end <= sliceStart || s.start >= sliceEnd) continue;
      points.add(Math.max(sliceStart, s.start));
      points.add(Math.min(sliceEnd, s.end));
    }
  }
  if (hasEmphasis) {
    for (const [start, end] of emphasis) {
      if (end <= sliceStart || start >= sliceEnd) continue;
      points.add(Math.max(sliceStart, start));
      points.add(Math.min(sliceEnd, end));
    }
  }
  const sorted = [...points].sort((a, b) => a - b);
  let out = "";
  for (let i = 0; i + 1 < sorted.length; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (a >= b) continue;
    const text = line.text.slice(a, b);
    let fg = hasSyntax ? "" : baseFg;
    if (hasSyntax) {
      for (const s of syntax) {
        if (s.start <= a && s.end >= b) { fg = s.ansi; break; }
      }
    }
    let emphasized = false;
    if (hasEmphasis) {
      for (const [start, end] of emphasis) {
        if (start <= a && end >= b) { emphasized = true; break; }
      }
    }
    let seg = text;
    if (fg) seg = `${fg}${seg}\x1b[39m\x1b[22m\x1b[23m\x1b[24m`;
    if (emphasized) {
      if (emphasisBg) seg = `${emphasisBg}${seg}${baseBg}`;
      else seg = `\x1b[4m${seg}\x1b[24m`;
    }
    out += seg;
  }
  return out;
}

/** pi-tui has no DiffRenderable: parse once, then paint only viewport chunks. */
export class PatchDiff {
  private readonly filePath: string;
  private readonly unified: Row[] = [];
  private readonly split: Row[] = [];
  private readonly folds = new Map<Row, number>();
  private readonly foldOrder: Row[] = [];
  private readonly expandedFolds = new Set<Row>();
  private readonly digits: number;
  private readonly placeholder: "unavailable" | "binary" | "tooLarge" | "deletedUnknown" | "noPatch" | "noTextChanges" | undefined;
  private language: Language;
  private readonly status: FilePatch["status"];
  private cacheSignature = "";
  private readonly chunks = new Map<number, string[]>();
  private wrapped: WrappedRow[] = [];
  private changeStarts: number[] = [];
  private totalRows = 0;
  private cacheTheme: Theme | undefined;
  private palette: RenderPalette | undefined;
  private highlightedForTheme: Theme | undefined;

  constructor(file: FilePatch, language: Language = "en") {
    this.filePath = file.file;
    this.language = language;
    this.status = file.status;
    let modes: string[] = file.patch.match(/^(?:old mode|new mode|new file mode|deleted file mode) [0-7]{6}$/gm) ?? [];
    if (file.oldMode !== undefined && file.newMode !== undefined && file.oldMode !== file.newMode) {
      modes = [];
      if (file.oldMode !== null) modes.push(`${file.newMode === null ? "deleted file mode" : "old mode"} ${file.oldMode}`);
      if (file.newMode !== null) modes.push(`${file.oldMode === null ? "new file mode" : "new mode"} ${file.newMode}`);
    }
    for (const header of modes) this.unified.push({ header });
    this.placeholder = file.unavailable ? "unavailable"
      : file.binary ? "binary"
      : file.tooLarge ? "tooLarge"
      : file.baselineUnknown && file.status === "deleted" ? "deletedUnknown"
      : !file.patch && modes.length === 0 ? "noPatch" : undefined;
    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    let maxLine = 0;
    if (!this.placeholder) for (const text of file.patch.replace(/\n$/, "").split("\n")) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        inHunk = true;
        this.unified.push({ header: displayText(text) });
        continue;
      }
      if (text.startsWith("diff --git ")) inHunk = false;
      if (!inHunk || ![" ", "+", "-", "\\"].includes(text[0] ?? "")) continue;
      const sign = text[0] as Line["sign"];
      const line: Line = { sign, text: displayText(text.slice(1)) };
      if (sign === " " || sign === "-") line.oldLine = oldLine++;
      if (sign === " " || sign === "+") line.newLine = newLine++;
      maxLine = Math.max(maxLine, line.oldLine ?? 0, line.newLine ?? 0);
      this.unified.push({ left: line, right: line });
    }
    this.digits = Math.max(1, String(maxLine).length);
    for (let start = 0; start < this.unified.length;) {
      if (!isContext(this.unified[start])) {
        start++;
        continue;
      }
      let end = start + 1;
      while (isContext(this.unified[end])) end++;
      if (end - start > MAX_UNFOLDED_CONTEXT_LINES) {
        const first = start + (isChange(this.unified[start - 1]) ? CONTEXT_LINES : 0);
        const next = this.unified[end];
        const endsWithoutNewline = next && !("header" in next) && next.left?.sign === "\\";
        const keepEnd = isChange(next) ? CONTEXT_LINES : endsWithoutNewline ? 1 : 0;
        const last = end - keepEnd;
        const anchor = this.unified[first]!;
        this.folds.set(anchor, last - first);
        this.foldOrder.push(anchor);
      }
      start = end;
    }
    for (let i = 0; i < this.unified.length;) {
      const row = this.unified[i]!;
      if ("header" in row || row.left?.sign === " " || row.left?.sign === "\\") {
        this.split.push(row);
        i++;
        continue;
      }
      const removed: Line[] = [];
      const added: Line[] = [];
      while (i < this.unified.length) {
        const next = this.unified[i]!;
        if ("header" in next || !next.left || !["-", "+"].includes(next.left.sign)) break;
        (next.left.sign === "-" ? removed : added).push(next.left);
        i++;
      }
      const paired = Math.min(removed.length, added.length);
      for (let j = 0; j < paired; j++) computeIntraLineEmphasis(removed[j]!, added[j]!);
      for (let j = 0; j < Math.max(removed.length, added.length); j++) this.split.push({ left: removed[j], right: added[j] });
    }
    if (!this.placeholder && this.unified.length === 0) this.placeholder = "noTextChanges";
  }

  private ensureSyntaxHighlighting(theme: Theme): void {
    if (this.highlightedForTheme === theme) return;
    this.highlightedForTheme = theme;
    // Only highlight when a real pi Theme is active and the file size is bounded.
    if (typeof theme.getFgAnsi !== "function" || !theme.colors) return;
    const lang = getLanguageFromPath(this.filePath);
    if (!lang || lang === "markdown") return;
    const oldLines: Line[] = [];
    const newLines: Line[] = [];
    let chars = 0;
    for (const row of this.unified) {
      if ("header" in row || !row.left) continue;
      const line = row.left;
      if (line.sign === "\\") continue;
      line.syntax = undefined;
      chars += line.text.length;
      if (line.sign === " " || line.sign === "-") oldLines.push(line);
      if (line.sign === " " || line.sign === "+") newLines.push(line);
    }
    if (oldLines.length + newLines.length === 0) return;
    if (Math.max(oldLines.length, newLines.length) > MAX_HIGHLIGHT_LINES || chars > MAX_HIGHLIGHT_CHARS) return;
    const fallbackAnsi = safeFgAnsi(theme, "mdCodeBlock");
    const apply = (lines: Line[]) => {
      if (!lines.length) return;
      try {
        const highlighted = highlightCode(lines.map((line) => line.text).join("\n"), lang);
        if (highlighted.length !== lines.length) return;
        const parsed = lines.map((line, i) => parseSyntaxSpans(highlighted[i]!, line.text));
        // Skip unsupported-grammar fallback where highlightCode wraps every non-empty line in mdCodeBlock.
        const isFallbackOnly = fallbackAnsi !== "" && parsed.every((spans, i) => {
          const text = lines[i]!.text;
          if (!text.length) return true;
          return spans !== undefined && spans.length === 1 && spans[0]!.start === 0 && spans[0]!.end === text.length && spans[0]!.ansi === fallbackAnsi;
        });
        if (isFallbackOnly) return;
        for (let i = 0; i < lines.length; i++) {
          if (parsed[i]) lines[i]!.syntax = parsed[i];
        }
      } catch {
        // Global pi theme may be uninitialized in isolated unit tests; fall back cleanly.
      }
    };
    apply(oldLines);
    apply(newLines);
  }

  private getPalette(theme: Theme): RenderPalette {
    if (this.palette?.theme === theme) return this.palette;
    this.palette = {
      theme,
      dimAnsi: safeFgAnsi(theme, "dim", "muted"),
      addedFg: safeFgAnsi(theme, "toolDiffAdded", "success"),
      removedFg: safeFgAnsi(theme, "toolDiffRemoved", "error"),
      contextFg: safeFgAnsi(theme, "toolDiffContext", "muted"),
      addedBg: safeBgAnsi(theme, "toolSuccessBg"),
      removedBg: safeBgAnsi(theme, "toolErrorBg"),
      addedEmphasisBg: emphasisBgAnsi(theme, "toolSuccessBg", "success"),
      removedEmphasisBg: emphasisBgAnsi(theme, "toolErrorBg", "error"),
      borderAnsi: safeFgAnsi(theme, "borderMuted", "muted"),
    };
    return this.palette;
  }

  setLanguage(language: Language): void {
    this.language = language;
    this.chunks.clear();
  }

  contextState(): "expandContext" | "foldContext" | undefined {
    if (!this.folds.size) return undefined;
    return this.expandedFolds.size < this.folds.size ? "expandContext" : "foldContext";
  }

  toggleContext(): void {
    if (!this.folds.size) return;
    if (this.expandedFolds.size < this.folds.size) {
      for (const anchor of this.folds.keys()) this.expandedFolds.add(anchor);
    } else {
      this.expandedFolds.clear();
    }
  }

  /** Expand one collapsed context block when clicked. */
  expandFoldAt(visualRow: number): boolean {
    const row = this.rowAt(visualRow);
    if (!row?.fold) return false;
    this.expandedFolds.add(row.source);
    this.cacheSignature = "";
    this.chunks.clear();
    return true;
  }

  getExpandedFoldIndices(): number[] {
    const indices: number[] = [];
    for (let i = 0; i < this.foldOrder.length; i++) {
      if (this.expandedFolds.has(this.foldOrder[i]!)) indices.push(i);
    }
    return indices;
  }

  restoreExpandedFoldIndices(indices: Iterable<number>): void {
    this.expandedFolds.clear();
    for (const i of indices) {
      const anchor = this.foldOrder[i];
      if (anchor) this.expandedFolds.add(anchor);
    }
    this.cacheSignature = "";
    this.chunks.clear();
  }

  effectiveView(view: DiffView): DiffView {
    return this.status === "modified" ? view : "unified";
  }

  private foldSignature(): string {
    if (!this.expandedFolds.size) return "0";
    if (this.expandedFolds.size === this.folds.size) return "all";
    return this.getExpandedFoldIndices().join(",");
  }

  private prepare(width: number, view: DiffView): void {
    const signature = `${width}:${view}:${this.foldSignature()}`;
    if (signature === this.cacheSignature) return;
    this.cacheSignature = signature;
    this.chunks.clear();
    this.wrapped = [];
    this.changeStarts = [];
    this.totalRows = 0;
    const sepWidth = width >= 4 ? 2 : 1;
    const leftWidth = Math.floor((width - sepWidth) / 2);
    const rows = view === "split" ? this.split : this.unified;
    let inChange = false;
    for (let i = 0; i < rows.length; i++) {
      const source = rows[i]!;
      const hidden = this.expandedFolds.has(source) ? undefined : this.folds.get(source);
      if (hidden !== undefined) {
        this.wrapped.push({ source, start: this.totalRows++, height: 1, left: wrap("", width), fold: { start: i, count: hidden } });
        i += hidden - 1;
        inChange = false;
        continue;
      }
      if (isChange(source)) {
        if (!inChange) this.changeStarts.push(this.totalRows);
        inChange = true;
      } else if ("header" in source || source.left?.sign !== "\\") inChange = false;
      let left: WrappedText;
      let right: WrappedText | undefined;
      if ("header" in source) {
        if (!ASCII_ONLY.test(source.header) && !source.metrics) source.metrics = measureGraphemes(source.header);
        left = wrap(source.header, width, source.metrics);
      } else if (source.left?.sign === "\\") {
        left = wrap(`\\${source.left.text}`, width);
      } else if (view === "unified") {
        left = wrapLine(source.left!, width - 2 * this.digits - 4);
      } else {
        left = source.left ? wrapLine(source.left, leftWidth - this.digits - 3) : wrap("", leftWidth - this.digits - 3);
        right = source.right ? wrapLine(source.right, width - leftWidth - sepWidth - this.digits - 3) : wrap("", width - leftWidth - sepWidth - this.digits - 3);
      }
      const height = Math.max(left.count, right?.count ?? 1);
      this.wrapped.push({ source, start: this.totalRows, height, left, right });
      this.totalRows += height;
    }
  }

  private rowAt(index: number): WrappedRow | undefined {
    let low = 0;
    let high = this.wrapped.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (this.wrapped[mid]!.start <= index) low = mid + 1;
      else high = mid;
    }
    const row = this.wrapped[low - 1];
    return row && index < row.start + row.height ? row : undefined;
  }

  rowCount(width: number, view: DiffView): number {
    this.prepare(width, this.effectiveView(view));
    return this.totalRows + (this.placeholder ? 1 : 0);
  }

  changeCount(): number {
    return this.changeStarts.length;
  }

  changeRow(index: number): number | undefined {
    return this.changeStarts[index];
  }

  adjacentChangeIndex(top: number, direction: -1 | 1): number | undefined {
    let low = 0;
    let high = this.changeStarts.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const start = this.changeStarts[mid]!;
      if (start < top || (direction === 1 && start === top)) low = mid + 1;
      else high = mid;
    }
    const idx = direction === 1 ? low : low - 1;
    return idx >= 0 && idx < this.changeStarts.length ? idx : undefined;
  }

  adjacentChange(top: number, direction: -1 | 1): number | undefined {
    const idx = this.adjacentChangeIndex(top, direction);
    return idx === undefined ? undefined : this.changeStarts[idx];
  }

  /** Keep the same source character visible when width or layout changes. */
  reflowTop(width: number, view: DiffView, top: number): number {
    view = this.effectiveView(view);
    if (this.cacheSignature === `${width}:${view}:${this.foldSignature()}`) return top;
    const old = this.rowAt(top);
    const part = old ? top - old.start : 0;
    const right = old && part >= old.left.count;
    const text = right ? old?.right : old?.left;
    const line = old && !("header" in old.source) ? right ? old.source.right : old.source.left : undefined;
    const offset = text ? partStart(text, part) : 0;
    this.prepare(width, view);
    if (!old) return top;
    const next = this.wrapped.find((item) => item.source === old.source || (line && !("header" in item.source) && (item.source.left === line || item.source.right === line)));
    if (!next) {
      const rows = view === "split" ? this.split : this.unified;
      const index = rows.indexOf(old.source);
      return this.wrapped.find(({ fold }) => fold && index >= fold.start && index < fold.start + fold.count)?.start ?? top;
    }
    const nextText = line && !("header" in next.source) && next.source.right === line && next.source.left !== line ? next.right! : next.left;
    let nextPart = nextText.starts ? 0 : Math.floor(offset / nextText.width);
    if (nextText.starts) {
      while (nextPart + 1 < nextText.count && nextText.starts[nextPart + 1]! <= offset) nextPart++;
    }
    return next.start + Math.min(nextPart, next.height - 1);
  }

  private paintLine(line: Line, gutterNums: string, signChar: string, text: WrappedText, part: number, size: number, theme: Theme, palette: RenderPalette): string {
    const start = partStart(text, part);
    const end = partEnd(text, part);
    const isAdded = line.sign === "+";
    const isRemoved = line.sign === "-";
    const baseBg = isAdded ? palette.addedBg : isRemoved ? palette.removedBg : "";
    const emphasisBg = isAdded ? palette.addedEmphasisBg : isRemoved ? palette.removedEmphasisBg : "";
    const baseFg = isAdded ? palette.addedFg : isRemoved ? palette.removedFg : palette.contextFg;
    const signFg = isAdded ? palette.addedFg : isRemoved ? palette.removedFg : palette.dimAnsi;
    const isContinuation = part > 0;
    const useFastAnsi = Boolean(baseFg || palette.dimAnsi);

    let styledRow: string;
    if (useFastAnsi) {
      const numPart = palette.dimAnsi ? `${palette.dimAnsi}${gutterNums}\x1b[39m\x1b[22m` : gutterNums;
      const signPart = isContinuation
        ? (palette.dimAnsi ? `${palette.dimAnsi}${signChar} \x1b[39m\x1b[22m` : `${signChar} `)
        : (signFg ? `${signFg}${signChar} \x1b[39m\x1b[22m` : `${signChar} `);
      const bodyPart = renderStyledSlice(line, start, end, baseFg, baseBg, emphasisBg);
      styledRow = fit(numPart + signPart + bodyPart, size);
    } else {
      // Fallback for mock themes that only implement theme.fg/theme.bg.
      const color = isAdded ? "success" : isRemoved ? "error" : "muted";
      styledRow = fit(theme.fg(color, `${gutterNums}${signChar} ${line.text.slice(start, end)}`), size);
    }
    if (isAdded) return baseBg ? `${baseBg}${styledRow}\x1b[49m` : theme.bg("toolSuccessBg", styledRow);
    if (isRemoved) return baseBg ? `${baseBg}${styledRow}\x1b[49m` : theme.bg("toolErrorBg", styledRow);
    return styledRow;
  }

  private paint(wrapped: WrappedRow, part: number, width: number, view: DiffView, theme: Theme, palette: RenderPalette): string {
    if (wrapped.fold) {
      const label = messages[this.language].foldedLines(wrapped.fold.count);
      return safeBg(theme, "customMessageBg", fit(theme.fg("muted", label), width));
    }
    const row = wrapped.source;
    if ("header" in row) {
      return safeBg(theme, "customMessageBg", fit(theme.fg("accent", partText(wrapped.left, part)), width));
    }
    if (row.left?.sign === "\\") {
      return fit(theme.fg("muted", partText(wrapped.left, part)), width);
    }
    const number = (value: number | undefined) => String(value ?? "").padStart(this.digits);
    if (view === "unified") {
      const line = row.left!;
      const nums = `${number(part === 0 ? line.oldLine : undefined)} ${number(part === 0 ? line.newLine : undefined)} `;
      return this.paintLine(line, nums, part === 0 ? line.sign : "↳", wrapped.left, part, width, theme, palette);
    }
    const sepWidth = width >= 4 ? 2 : 1;
    const leftWidth = Math.floor((width - sepWidth) / 2);
    const rightWidth = width - leftWidth - sepWidth;
    const side = (line: Line | undefined, text: WrappedText, size: number, old: boolean) => {
      if (!line || part >= text.count) return fit("", size);
      const nums = `${number(part === 0 ? (old ? line.oldLine : line.newLine) : undefined)} `;
      return this.paintLine(line, nums, part === 0 ? line.sign : "↳", text, part, size, theme, palette);
    };
    const bar = palette.borderAnsi ? `${palette.borderAnsi}│\x1b[39m` : theme.fg("borderMuted", "│");
    const sep = sepWidth === 2 ? bar + " " : bar;
    return side(row.left, wrapped.left, leftWidth, true) + sep + side(row.right, wrapped.right!, rightWidth, false);
  }

  renderViewport(width: number, height: number, top: number, view: DiffView, theme: Theme): string[] {
    view = this.effectiveView(view);
    this.prepare(width, view);
    if (theme !== this.cacheTheme) {
      this.chunks.clear();
      this.cacheTheme = theme;
      this.palette = undefined;
    }
    this.ensureSyntaxHighlighting(theme);
    const palette = this.getPalette(theme);
    const maxChunks = this.totalRows >= VIRTUAL_MIN_LINES ? 4 : 8;
    return Array.from({ length: height }, (_, offset) => {
      const index = top + offset;
      if (this.placeholder && index === this.totalRows) return fit(theme.fg("muted", messages[this.language][this.placeholder]), width);
      const row = this.rowAt(index);
      if (!row) return fit("", width);
      const chunkIndex = Math.floor(index / VIRTUAL_CHUNK_LINES);
      let chunk = this.chunks.get(chunkIndex);
      if (!chunk) {
        const start = chunkIndex * VIRTUAL_CHUNK_LINES;
        chunk = Array.from({ length: Math.min(VIRTUAL_CHUNK_LINES, this.totalRows - start) }, (_, i) => {
          const item = this.rowAt(start + i)!;
          return this.paint(item, start + i - item.start, width, view, theme, palette);
        });
        this.chunks.set(chunkIndex, chunk);
        if (this.chunks.size > maxChunks) this.chunks.delete(this.chunks.keys().next().value!);
      }
      return chunk[index % VIRTUAL_CHUNK_LINES]!;
    });
  }

  invalidate(): void {
    this.chunks.clear();
    this.palette = undefined;
    this.highlightedForTheme = undefined;
  }
}
