import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { SnapshotStore } from "./snapshot.ts";
import {
  MAX_TOTAL_PATCH_BYTES,
  MAX_PATCH_BYTES,
  emptyPatch,
  isBinary,
  makeFilePatch,
  type FilePatch,
  type FileMode,
} from "./diff-engine.ts";
import { appendTurnDiff, collectTurnDiffs, type TrackingIssue, type TurnDiffEntryData } from "./store.ts";
import { shellTargets } from "./shell-targets.ts";
import type { Language } from "./language.ts";

interface FileState {
  hash: string;
  mode: FileMode;
  binary: boolean;
  tooLarge?: true;
}

/** A file registered for the current turn. */
interface RegisteredFile {
  before: FileState | null;
  /** True when capturing the pre-execution contents failed. */
  baselineUnknown: boolean;
  unavailable?: boolean;
  result?: FileState | null;
}

/** Only explicit write targets enter task history; workspace scans cannot prove authorship. */
export class Tracker {
  readonly snapshotStore: SnapshotStore;
  private cwd = process.cwd();

  private turnNumber = 0;
  private turnFiles = new Map<string, RegisteredFile>();
  private toolTargets = new Map<string, Set<string>>();
  /** Restored / accumulated turn diffs on the current branch. */
  private turnDiffs: TurnDiffEntryData[] = [];
  private active = false;
  private starting: Promise<void> | undefined;
  private finalizing: Promise<void> | undefined;
  private issues = new Set<TrackingIssue>();

  private readonly pi: ExtensionAPI;

  constructor(pi: ExtensionAPI, snapshotStore = new SnapshotStore()) {
    this.pi = pi;
    this.snapshotStore = snapshotStore;
  }

  // ------------------------------------------------------ change recording

  /** Keep workspace paths relative and external identities absolute. */
  private normalize(path: string, cwd = this.cwd): string | null {
    if (path.includes("\0")) return null;
    const absolute = resolve(cwd, path);
    const rel = relative(cwd, absolute).split(sep).join("/");
    if (!rel || rel === ".") return null;
    return rel.startsWith("../") || rel === ".." || isAbsolute(rel) ? absolute : rel;
  }

  /**
   * Single change-recording entry point. First registration wins: a file
   * already registered by a writer keeps its baseline. Reads can never
   * establish write ownership, even if the file later changes on disk.
   */
  async recordFileChange(path: string, opts: { fromToolEvent?: boolean; followSymlinks?: boolean; cwd?: string; toolPath?: boolean; observeOnly?: boolean; toolCallId?: string } = {}): Promise<void> {
    if (!opts.fromToolEvent || opts.observeOnly) return;
    if (opts.fromToolEvent) {
      // Match pi's explicit file-tool path rules, then identify symlink parents.
      if (opts.toolPath) {
        path = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
        if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
        if (path.startsWith("file://")) {
          try { path = fileURLToPath(path); }
          catch { this.issues.add("capture"); return; }
        }
      }
      path = resolve(opts.cwd ?? this.cwd, path);
      try {
        path = opts.followSymlinks ? await realpath(path) : join(await realpath(dirname(path)), basename(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.issues.add("capture");
        if (opts.followSymlinks) {
          // writeFile follows even a dangling final symlink and creates its target.
          for (let depth = 0; depth < 40; depth++) {
            try {
              if (!(await lstat(path)).isSymbolicLink()) break;
              path = resolve(dirname(path), await readlink(path));
            } catch { break; }
          }
        }
        // A newly created file still has a resolvable parent in the common case.
        try { path = join(await realpath(dirname(path)), basename(path)); } catch { /* Keep the lexical path. */ }
      }
    }
    const file = this.normalize(path);
    if (file === null) return;
    if (opts.toolCallId) {
      const files = this.toolTargets.get(opts.toolCallId) ?? new Set<string>();
      files.add(file);
      this.toolTargets.set(opts.toolCallId, files);
    }
    const existing = this.turnFiles.get(file);
    if (existing) {
      // Intervening writes from another actor cannot be folded into this task's net patch.
      if (existing.result !== undefined) {
        try {
          const state = await this.captureFileState(file, false);
          if (state?.hash !== existing.result?.hash || state?.mode !== existing.result?.mode) {
            existing.unavailable = true;
            this.issues.add("capture");
          }
        } catch { existing.unavailable = true; this.issues.add("capture"); }
      }
      return;
    }

    let registered: RegisteredFile;
    try {
      // Capture immediately before Pi's first write, excluding earlier changes by other actors.
      registered = { before: await this.captureFileState(file), baselineUnknown: false };
    } catch (error) {
      this.issues.add("capture");
      if (["EISDIR", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      registered = { before: null, baselineUnknown: true, unavailable: true };
    }
    // Parallel pre-tool hooks must not overwrite the first captured baseline.
    if (!this.turnFiles.has(file)) this.turnFiles.set(file, registered);
  }

  /** Freeze the tool's result before later work by another process can alter the file. */
  async onToolEnd(toolCallId: string): Promise<void> {
    const files = this.toolTargets.get(toolCallId);
    if (!files) return;
    try {
      for (const file of files) {
        const registered = this.turnFiles.get(file);
        if (!registered) continue;
        try { registered.result = await this.captureFileState(file, !registered.unavailable); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EISDIR" && !registered.baselineUnknown && registered.before === null) registered.result = null;
          else registered.unavailable = true;
          this.issues.add("capture");
        }
      }
    } finally { this.toolTargets.delete(toolCallId); }
  }

  /** Keep only metadata in memory between tool calls. */
  private async captureFileState(file: string, cache = true): Promise<FileState | null> {
    const path = resolve(this.cwd, file);
    let content: Buffer;
    let mode: FileMode;
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        mode = "120000";
        content = await readlink(path, { encoding: "buffer" });
      } else {
        if (!info.isFile()) throw Object.assign(new Error(`Unsupported file type: ${file}`), { code: info.isDirectory() ? "EISDIR" : "ENOTSUP" });
        mode = info.mode & 0o100 ? "100755" : "100644";
        if (info.size > MAX_PATCH_BYTES) {
          const hash = createHash("sha256");
          let binary = false;
          const decoder = new TextDecoder("utf-8", { fatal: true });
          for await (const chunk of createReadStream(path)) {
            hash.update(chunk);
            if (binary) continue;
            try { decoder.decode(chunk, { stream: true }); binary = chunk.includes(0); }
            catch { binary = true; }
          }
          if (!binary) {
            try { decoder.decode(); } catch { binary = true; }
          }
          return { hash: hash.digest("hex"), mode, binary, tooLarge: true };
        }
        content = await readFile(path);
      }
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
    const tooLarge = content.byteLength > MAX_PATCH_BYTES;
    const hash = cache && !tooLarge ? await this.snapshotStore.put(content) : SnapshotStore.hash(content);
    return { hash, mode, binary: isBinary(content), ...(tooLarge ? { tooLarge: true } : {}) };
  }

  // ------------------------------------------------------------------ hooks

  /** Start a task without scanning unrelated workspaces. */
  async onTurnStart(cwd = this.cwd): Promise<void> {
    if (this.active) return this.starting;
    this.active = true;
    this.finalizing = undefined;
    this.starting = this.startTurn(cwd).catch(() => { this.issues.add("capture"); });
    await this.starting;
  }

  private async startTurn(cwd: string): Promise<void> {
    const directory = await realpath(cwd).catch(() => resolve(cwd));
    this.cwd = directory;
    this.turnNumber += 1;
    this.turnFiles.clear();
    this.toolTargets.clear();
    this.issues.clear();
  }

  /** Called before every shell tool execution (tool_call of bash/powershell). */
  async onBashStart(toolCallId: string, command?: string, cwd = this.cwd, shell = "bash"): Promise<void> {
    if (command !== undefined && shell === "bash") {
      try {
        const collected = await shellTargets(command, cwd);
        if (collected.incomplete) this.issues.add("shell");
        for (const target of collected.targets) {
          await this.recordFileChange(target.path, { fromToolEvent: true, followSymlinks: target.followSymlinks, observeOnly: target.observeOnly, toolCallId });
        }
      } catch { this.issues.add("shell"); }
    } else this.issues.add("shell");
  }

  async onBashEnd(toolCallId: string): Promise<void> {
    await this.onToolEnd(toolCallId);
  }

  /** Persist only explicit Pi write targets after the task settles. */
  async finalizeTurn(summary?: { language: Language; aborted: boolean }): Promise<void> {
    if (this.finalizing) return this.finalizing;
    if (!this.active) return;
    this.finalizing = this.finishTurn(summary).finally(() => { this.active = false; });
    return this.finalizing;
  }

  private async finishTurn(summary?: { language: Language; aborted: boolean }): Promise<void> {
    await this.starting;
    const patches: FilePatch[] = [];
    let capped = false;
    let total = 0;
    for (const file of [...this.turnFiles.keys()].sort()) {
      const registered = this.turnFiles.get(file)!;
      let after = registered.result;
      const oldHash = registered.before?.hash ?? null;
      const oldMode = registered.baselineUnknown ? undefined : registered.before?.mode ?? null;
      let unavailable = registered.unavailable ?? false;
      try {
        const pending = [...this.toolTargets.values()].some((files) => files.has(file));
        if (pending) {
          this.issues.add("capture");
          if (registered.result === undefined) continue;
        }
        if (after === undefined && !unavailable) after = await this.captureFileState(file);
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EISDIR" && oldMode === null) {
          this.issues.add("capture");
          continue;
        }
        unavailable = true;
        this.issues.add("capture");
      }
      const newHash = after?.hash ?? null;
      const newMode = after === undefined ? undefined : after?.mode ?? null;
      // No-op registration (failed edit, touch without change): drop.
      if (!unavailable && oldHash === newHash && oldMode === newMode && !registered.baselineUnknown) continue;

      let patch: FilePatch;
      const status = registered.unavailable ? "modified"
        : oldHash === null && !registered.baselineUnknown ? "added"
        : !unavailable && after === null ? "deleted" : "modified";
      const binary = !unavailable && !capped && (registered.before?.binary || after?.binary);
      const oversized = !unavailable && !binary && (registered.before?.tooLarge || after?.tooLarge);
      if (unavailable || capped || binary || oversized) {
        // Once the total cap is hit, remaining files degrade (opencode totalPatch).
        patch = {
          file,
          status,
          patch: binary ? "" : emptyPatch(file),
          additions: 0,
          deletions: 0,
          ...(binary ? { binary: true } : {}),
          ...(capped || oversized ? { tooLarge: true } : {}),
          ...(unavailable ? { unavailable: true } : {}),
          ...(registered.baselineUnknown ? { baselineUnknown: true } : {}),
          oldHash,
          ...(unavailable ? {} : { newHash }),
        };
      } else {
        const oldContent = oldHash !== null ? await this.snapshotStore.get(oldHash) : null;
        const newContent = newHash !== null ? await this.snapshotStore.get(newHash) : null;
        if ((oldHash !== null && oldContent === null) || (newHash !== null && newContent === null)) {
          this.issues.add("capture");
          patch = { file, status, patch: emptyPatch(file), additions: 0, deletions: 0, unavailable: true, oldHash, newHash };
        } else {
          patch = makeFilePatch(file, oldContent, newContent, { oldHash, newHash });
        }
      }

      if (oldMode !== undefined) patch.oldMode = oldMode;
      if (newMode !== undefined) patch.newMode = newMode;

      const bytes = Buffer.byteLength(patch.patch, "utf8");
      if (total + bytes > MAX_TOTAL_PATCH_BYTES) {
        capped = true;
        patch = { ...patch, patch: emptyPatch(file), additions: 0, deletions: 0, tooLarge: true };
      } else {
        total += bytes;
      }
      patches.push(patch);
    }

    this.turnFiles.clear();
    this.toolTargets.clear();

    // Empty turns still carry their number so reload and Last turn remain accurate.
    if (this.turnNumber === 0) return;

    const data: TurnDiffEntryData = {
      turn: this.turnNumber,
      endedAt: new Date().toISOString(),
      fileCount: patches.length,
      patches,
      cwd: this.cwd,
      ...(summary ? { summary: { ...summary, issues: [...this.issues] } } : {}),
    };
    appendTurnDiff(this.pi.appendEntry.bind(this.pi), data);
    this.turnDiffs.push(data);
  }

  noteUntrackedTool(): void {
    this.issues.add("tools");
  }

  /** Release unfinished task state on shutdown or branch switch. */
  async dispose(): Promise<void> {
    await this.starting;
    if (this.finalizing) await this.finalizing.catch(() => {});
    this.toolTargets.clear();
    this.active = false;
  }

  // -------------------------------------------------------------- accessors

  /** All persisted turn diffs on the current branch, in order. */
  turns(): readonly TurnDiffEntryData[] {
    return this.turnDiffs;
  }

  /**
   * Session-cumulative patches per file: first appearance old side → latest
   * new side (opencode session-diff semantics). Recomputed from cached blobs
   * via makeFilePatch when both sides are available; otherwise degrades to the
   * file's last per-turn patch.
   */
  async sessionPatches(cwd = this.cwd): Promise<FilePatch[]> {
    const root = await realpath(cwd).catch(() => resolve(cwd));
    const first = new Map<string, FilePatch>();
    const last = new Map<string, FilePatch>();
    const interrupted = new Set<string>();
    for (const turn of this.turnDiffs) {
      for (const fp of turn.patches) {
        const absolute = resolve(turn.cwd ?? root, fp.file);
        const file = this.normalize(absolute, root) ?? absolute;
        const patch = file === fp.file ? fp : { ...fp, file };
        const previous = last.get(file);
        if (previous && (previous.unavailable || patch.unavailable || previous.newHash === undefined || patch.oldHash === undefined || previous.newHash !== patch.oldHash || previous.newMode !== patch.oldMode)) interrupted.add(file);
        if (!first.has(file)) first.set(file, patch);
        last.set(file, patch);
      }
    }
    const result: FilePatch[] = [];
    let total = 0;
    let capped = false;
    const append = (patch: FilePatch) => {
      const bytes = Buffer.byteLength(patch.patch);
      if (capped || total + bytes > MAX_TOTAL_PATCH_BYTES) {
        capped = true;
        result.push({ ...patch, patch: emptyPatch(patch.file), tooLarge: true });
      } else {
        total += bytes;
        result.push(patch);
      }
    };
    for (const file of [...first.keys()].sort()) {
      const f = first.get(file)!;
      const l = last.get(file)!;
      const oldHash = f.oldHash;
      const newHash = l.newHash;
      const oldMode = f.oldMode === undefined && oldHash === null ? null : f.oldMode;
      const newMode = l.newMode === undefined && newHash === null ? null : l.newMode;
      if (interrupted.has(file)) {
        append({ ...l, cumulativeFallback: true });
        continue;
      }
      if (!f.baselineUnknown && !f.unavailable && !l.unavailable && oldHash !== undefined && oldHash === newHash && (oldHash === null || oldMode === newMode)) continue;
      // One recorded change is already a self-contained cumulative patch.
      if (f === l) {
        append(l);
        continue;
      }
      const fallback: FilePatch = { ...l, cumulativeFallback: true };
      if ((l.binary || l.tooLarge) && !f.baselineUnknown && !f.unavailable && !l.unavailable && oldHash !== undefined && newHash !== undefined) {
        Object.assign(fallback, { status: oldHash === null ? "added" : newHash === null ? "deleted" : "modified", oldHash, oldMode });
      }
      if (f.baselineUnknown || f.unavailable || l.unavailable || oldHash === undefined || newHash === undefined || (oldMode === undefined) !== (newMode === undefined)) {
        append(fallback);
        continue;
      }
      const oldContent =
        oldHash !== null ? await this.snapshotStore.get(oldHash) : null;
      const newContent = newHash !== null ? await this.snapshotStore.get(newHash) : null;
      if ((oldHash !== null && oldContent === null) || (newHash !== null && newContent === null)) {
        // Cache miss (evicted / old session): degrade to the last turn patch.
        append(fallback);
        continue;
      }
      const recomputed = makeFilePatch(file, oldContent, newContent, {
        oldHash,
        newHash,
        oldMode,
        newMode,
        baselineUnknown: f.baselineUnknown,
      });
      if (recomputed.oldHash === recomputed.newHash && recomputed.oldMode === recomputed.newMode && recomputed.status === "modified") {
        // Net-zero across the session: file added and reverted, etc.
        continue;
      }
      append(recomputed);
    }
    return result;
  }

  /**
   * Rebuild Tracker state from `pi-diff.turn` custom entries on the active
   * branch (session reload / resume / branch switch).
   */
  restoreFromSession(sessionManager: { getBranch(): SessionEntry[] }): void {
    this.turnDiffs = collectTurnDiffs(sessionManager.getBranch());
    this.turnNumber = this.turnDiffs.reduce((max, t) => Math.max(max, t.turn), 0);
    this.turnFiles.clear();
    this.toolTargets.clear();
    this.active = false;
    this.starting = undefined;
    this.finalizing = undefined;
  }

  async cleanupCaches(): Promise<void> {
    await this.snapshotStore.cleanup();
  }
}
