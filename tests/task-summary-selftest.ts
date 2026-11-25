/** Dynamic target capture and honest task receipts; all writes use temporary roots. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Tracker } from "../src/tracker.ts";
import { SnapshotStore } from "../src/snapshot.ts";
import { shellTargets } from "../src/shell-targets.ts";
import { taskSummary } from "../src/tui/task-summary.ts";
import { makeFilePatch, MAX_PATCH_BYTES } from "../src/diff-engine.ts";
import { collectTurnDiffs, CUSTOM_TYPE } from "../src/store.ts";
import { buildFileTree, flattenFileTree } from "../src/tui/file-tree-utils.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Git } from "../src/git.ts";

const exec = promisify(execFile);
const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as never;
const summary = { language: "en", aborted: false } as const;
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

async function fixture(fn: (t: Tracker, cwd: string, outside: string) => Promise<void>) {
  const temporary = await mkdtemp(join(tmpdir(), "pi-diff-task-"));
  const root = await realpath(temporary);
  const cwd = join(root, "work");
  const outside = join(root, "outside");
  await mkdir(cwd);
  await mkdir(outside);
  const t = new Tracker({ appendEntry: () => {} } as never, new SnapshotStore(join(root, "cache")));
  try { await fn(t, cwd, outside); }
  finally { await t.dispose(); await rm(root, { recursive: true, force: true }); }
}

async function shell(t: Tracker, cwd: string, command: string) {
  const id = String(Math.random());
  await t.onBashStart(id, command, cwd);
  await exec("/bin/sh", ["-c", command], { cwd });
  await t.onBashEnd(id);
}

test("literal shell targets handle quotes, redirects, descriptors, comments and cd without execution", async () => {
  const root = "/tmp/literal-root";
  const result = await shellTargets("# comment\ncd 'space dir' &&\ncat in > 'out file' 2>/dev/null && tee -a -- '-file' < in", root);
  assert.deepEqual(result.targets.filter((t) => !t.observeOnly).map((t) => t.path), [join(root, "space dir/out file"), join(root, "space dir/-file")]);
  assert.equal(result.incomplete, false);
  assert.deepEqual(await shellTargets("cat a; grep x b; rg foo src", root), { targets: [{ path: join(root, "a"), followSymlinks: true, observeOnly: true }], incomplete: false });
  assert.deepEqual((await shellTargets("cat a 2>&1", root)).targets.filter((t) => !t.observeOnly), []);
  for (const command of ["python script.py", 'cat x > "$DEST"', 'echo "$(touch hidden)"', "rm *.txt", "touch $(echo secret)", "cat <<'END'\ntext\nEND", "rg --pre script x"]) {
    assert.equal((await shellTargets(command, root)).incomplete, true, command);
  }
  const literal = await shellTargets("touch '$DEST' '@name' 'a　b'", root);
  assert.deepEqual(literal.targets.map((t) => t.path), [join(root, "$DEST"), join(root, "@name"), join(root, "a　b")]);
});

test("no-Git dynamic shell capture computes exact external overwrite, copy, move and deletion", async () => {
  await fixture(async (t, cwd, outside) => {
    await writeFile(join(outside, "same"), "old\n");
    await writeFile(join(cwd, "same"), "inside\n");
    await t.onTurnStart(cwd);
    await shell(t, cwd, `cat same > ${quote(join(outside, "same"))}`);
    await shell(t, cwd, `cp same ${quote(outside)}`); // A second identical write is a no-op.
    await shell(t, cwd, `mv same ${quote(join(outside, "moved"))}`);
    await t.finalizeTurn(summary);
    const patches = t.turns()[0]!.patches;
    assert.deepEqual(patches.map((p) => [p.file, p.status]), [
      [join(outside, "moved"), "added"], [join(outside, "same"), "modified"], ["same", "deleted"],
    ]);
    assert.ok(patches.every((p) => !p.baselineUnknown));
    assert.match(patches.find((p) => p.file === join(outside, "same"))!.patch, /-old\n\+inside/);
    assert.equal(t.turns()[0]!.summary!.issues.length, 0);
  });
});

test("tool targets and shell targets share the first baseline and remove net-zero changes", async () => {
  await fixture(async (t, cwd, outside) => {
    const file = join(outside, "file");
    await writeFile(file, "initial\n");
    await t.onTurnStart(cwd);
    await t.recordFileChange(file, { fromToolEvent: true });
    await writeFile(file, "temporary\n");
    await t.onTurnStart(cwd); // A retry must not replace the first baseline.
    await shell(t, cwd, `cat /dev/null > ${quote(file)}`);
    await t.recordFileChange(file, { fromToolEvent: true, toolCallId: "restore" });
    await writeFile(file, "initial\n");
    await t.onToolEnd("restore");
    await shell(t, cwd, "touch created; rm created");
    await Promise.all([t.finalizeTurn(summary), t.finalizeTurn(summary)]);
    await t.finalizeTurn(summary);
    assert.equal(t.turns().length, 1);
    assert.deepEqual(t.turns()[0]!.patches, []);
    await t.onTurnStart(cwd);
    await t.recordFileChange(file, { fromToolEvent: true });
    await writeFile(file, "next\n");
    await t.finalizeTurn(summary);
    assert.match(t.turns()[1]!.patches[0]!.patch, /-initial\n\+next/);
    assert.equal(t.turns()[1]!.turn, 2);
  });
});

test("shell literals retain @ and Unicode spaces, and do not falsely report read-only arguments", async () => {
  await fixture(async (t, cwd) => {
    await t.onTurnStart(cwd);
    await shell(t, cwd, "touch '@file' a　b; cat '@file'");
    await t.finalizeTurn(summary);
    assert.deepEqual(t.turns()[0]!.patches.map((p) => p.file), ["@file", "a　b"]);
  });
});

test("conditional cd cannot attribute another process's write to an unvisited directory", async () => {
  await fixture(async (t, cwd, outside) => {
    await mkdir(join(cwd, "sub"));
    const command = `false && cd sub && true; printf Pi > result; printf confirmed > ${quote(join(outside, "confirmed"))}`;
    await t.onTurnStart(cwd);
    await t.onBashStart("conditional", command, cwd);
    await exec("/bin/sh", ["-c", command], { cwd });
    await exec(process.execPath, ["-e", "require('node:fs').writeFileSync('sub/result', 'other process')"], { cwd });
    await t.onBashEnd("conditional");
    await t.finalizeTurn(summary);
    assert.deepEqual(t.turns()[0]!.patches.map((item) => item.file), [join(outside, "confirmed")]);
    assert.deepEqual(t.turns()[0]!.summary!.issues, ["shell"]);
  });
});

test("Bash directory changes cannot attribute another process's write to the original cwd", async () => {
  for (const changeDirectory of ["pushd sub >/dev/null", ". ./change-dir.sh", "command -p cd sub"]) {
    await fixture(async (t, cwd, outside) => {
      await mkdir(join(cwd, "sub"));
      await writeFile(join(cwd, "change-dir.sh"), "cd sub\n");
      await writeFile(join(cwd, "result"), "original\n");
      const absolute = quote(join(outside, "absolute"));
      const command = `${changeDirectory} && printf Pi > result && printf explicit > ${absolute}; cd ${quote(cwd)} && printf resolved > restored`;
      await t.onTurnStart(cwd);
      await t.onBashStart("change-dir", command, cwd);
      await exec("/bin/bash", ["-c", command], { cwd });
      assert.equal(await readFile(join(cwd, "sub", "result"), "utf8"), "Pi");
      await exec(process.execPath, ["-e", "require('node:fs').writeFileSync('result', 'other process')"], { cwd });
      await t.onBashEnd("change-dir");
      await t.finalizeTurn(summary);
      const turn = t.turns()[0]!;
      assert.deepEqual(turn.patches.map((item) => item.file), [join(outside, "absolute"), "restored"], changeDirectory);
      assert.deepEqual(turn.summary!.issues, ["shell"]);
    });
  }

  for (const command of ["pushd +1 && touch result", "popd && printf Pi > result", "builtin popd; touch result", "source script.sh && touch result", "eval 'cd sub' && touch result"]) {
    assert.deepEqual(await shellTargets(command, "/tmp"), { targets: [], incomplete: true });
  }
});

test("a trailing slash identifies a copy into a directory created by the same command", async () => {
  await fixture(async (t, cwd) => {
    await writeFile(join(cwd, "source"), "copied\n");
    await t.onTurnStart(cwd);
    await shell(t, cwd, "mkdir new && cp source new/");
    await t.finalizeTurn(summary);
    const [file] = t.turns()[0]!.patches;
    assert.equal(file!.file, "new/source");
    assert.match(file!.patch, /\+copied/);
  });
});

test("builtin writes follow existing and dangling links to actual external targets", async () => {
  await fixture(async (t, cwd, outside) => {
    for (const exists of [true, false]) {
      const name = exists ? "existing" : "new";
      const target = join(outside, name);
      if (exists) await writeFile(target, "old\n");
      const link = join(cwd, name);
      await symlink(target, link);
      await t.onTurnStart(cwd);
      await t.recordFileChange(link, { fromToolEvent: true, followSymlinks: true });
      await writeFile(link, "new\n");
      await t.finalizeTurn(summary);
      const patch = t.turns().at(-1)!.patches[0]!;
      assert.equal(patch.file, target);
      assert.equal(patch.status, exists ? "modified" : "added");
      assert.equal(patch.oldMode, exists ? "100644" : null);
      assert.equal(patch.baselineUnknown, undefined);
    }
  });
});

test("Git external targets use their actual pre-tool contents, not another repository's HEAD", async () => {
  await fixture(async (t, cwd, outside) => {
    for (const dir of [cwd, outside]) {
      const git = (...args: string[]) => exec("git", args, { cwd: dir });
      await git("init", "-q");
      await git("config", "user.name", "test");
      await git("config", "user.email", "test@example.invalid");
      await writeFile(join(dir, "file"), "committed\n");
      await git("add", "file");
      await git("commit", "-qm", "base");
    }
    const file = join(outside, "file");
    await writeFile(file, "pre-dirty\n");
    await t.onTurnStart(cwd);
    await t.recordFileChange(file, { fromToolEvent: true });
    await writeFile(file, "updated\n");
    await t.finalizeTurn(summary);
    assert.match(t.turns()[0]!.patches[0]!.patch, /-pre-dirty\n\+updated/);
    assert.ok(!t.turns()[0]!.patches[0]!.patch.includes("committed"));
    const restored = new Tracker({ appendEntry: () => {} } as never, t.snapshotStore);
    restored.restoreFromSession({ getBranch: () => t.turns().map((data) => ({ type: "custom", customType: CUSTOM_TYPE, data })) as never });
    assert.deepEqual(restored.turns(), t.turns());
    assert.equal((await restored.sessionPatches())[0]!.file, file);
  });
});

test("unknown scripts and failed scans preserve known results and disclose incomplete coverage", async () => {
  await fixture(async (t, cwd, outside) => {
    await t.onTurnStart(cwd);
    const target = join(outside, "known");
    await t.recordFileChange(target, { fromToolEvent: true });
    await writeFile(target, "known\n");
    await t.onBashStart("script", "python hidden.py", cwd);
    await t.onBashEnd("script");
    await t.finalizeTurn({ ...summary, aborted: true });
    const turn = t.turns()[0]!;
    assert.equal(turn.patches.length, 1);
    assert.deepEqual(turn.summary!.issues, ["shell"]);
    const text = taskSummary(turn, theme)!.render(120).join("\n");
    assert.match(text, /Interrupted/);
    assert.doesNotMatch(text, /scripts may write elsewhere|scan failed/);
    assert.match(text, /\+1/);
  });
});

test("dynamic directory candidates never invent changed files and unknown baselines hide precise counts", async () => {
  await fixture(async (t, cwd) => {
    await writeFile(join(cwd, "file"), "before\n");
    await t.onTurnStart(cwd);
    await shell(t, cwd, "mkdir out; cp file out; echo after > file");
    await t.finalizeTurn(summary);
    assert.ok(!t.turns()[0]!.patches.some((p) => p.file === "out"));
    assert.ok(t.turns()[0]!.summary!.issues.includes("capture"));
  });
  const data = { turn: 1, endedAt: new Date().toISOString(), fileCount: 1, patches: [
    { ...makeFilePatch("unknown", null, Buffer.from("after\n")), baselineUnknown: true },
  ] };
  const text = taskSummary(data, theme)!.render(100).join("\n");
  assert.match(text, /\?  unknown.*—/);
  assert.ok(!text.includes("+1"));
});

test("receipt data survives replay, validates metadata and escapes terminal controls", () => {
  const data = { turn: 1, endedAt: new Date().toISOString(), fileCount: 1, summary: { ...summary, language: "zh-CN", issues: [] }, patches: [makeFilePatch("evil\x1b[31m\nfile", null, Buffer.from("hello\n"))] };
  const entries = [{ type: "custom", customType: CUSTOM_TYPE, data }] as never;
  assert.equal(collectTurnDiffs(entries).length, 1);
  const rendered = taskSummary(data, theme)!.render(120).join("\n");
  assert.match(rendered, /本次任务变更/);
  assert.match(rendered, /evil\\x1b\[31m\\nfile/);
  assert.ok(!rendered.includes("\x1b"));
  assert.equal(taskSummary({ ...data, summary: { ...summary, issues: ["unknown"] } }, theme), undefined);
  const binary = { ...data, summary: undefined, patches: [makeFilePatch("image", null, Buffer.from([0, 1]))] };
  assert.match(taskSummary(binary, theme)!.render(120).join("\n"), /Binary file changed/);
});

test("explicit writes after an opaque operation start from their own pre-execution contents", async () => {
  await fixture(async (t, cwd, outside) => {
    const path = join(outside, "late");
    await writeFile(path, "task start\n");
    await t.onTurnStart(cwd);
    await t.onBashStart("opaque", "python hidden.py", cwd);
    await writeFile(path, "hidden write\n");
    await t.onBashEnd("opaque");
    await t.recordFileChange(path, { fromToolEvent: true });
    await writeFile(path, "tool write\n");
    await t.finalizeTurn(summary);
    assert.equal(t.turns()[0]!.patches[0]!.baselineUnknown, undefined);
    const rendered = taskSummary(t.turns()[0], theme)!.render(120).join("\n");
    assert.match(rendered, /M .*late.*\+1.*-1/);
    assert.match(t.turns()[0]!.patches[0]!.patch, /-hidden write\n\+tool write/);
  });
});

test("session totals disambiguate same-name files after a cwd change", async () => {
  await fixture(async (t, cwd, outside) => {
    for (const directory of [cwd, outside]) {
      await t.onTurnStart(directory);
      await t.recordFileChange(join(directory, "same"), { fromToolEvent: true });
      await writeFile(join(directory, "same"), "created\n");
      await t.finalizeTurn(summary);
    }
    assert.deepEqual((await t.sessionPatches()).map((p) => p.file), [join(cwd, "same"), "same"]);
    assert.equal(t.turns()[0]!.cwd, cwd);
    assert.equal(t.turns()[1]!.cwd, outside);
  });
});

test("session totals merge external and relative names for the same file across cwd changes", async () => {
  await fixture(async (t, cwd, outside) => {
    const file = join(outside, "same");
    await writeFile(file, "before\n");
    for (const [root, contents] of [[cwd, "middle\n"], [outside, "after\n"]] as const) {
      await t.onTurnStart(root);
      await t.recordFileChange(file, { fromToolEvent: true, toolCallId: "write" });
      await writeFile(file, contents);
      await t.onToolEnd("write");
      await t.finalizeTurn(summary);
    }
    const reloaded = new Tracker({ appendEntry: () => {} } as never, t.snapshotStore);
    reloaded.restoreFromSession({ getBranch: () => t.turns().map((data) => ({ type: "custom", customType: CUSTOM_TYPE, data })) as never });
    for (const [root, name] of [[outside, "same"], [cwd, file]] as const) {
      const patches = await reloaded.sessionPatches(root);
      assert.deepEqual(patches.map((item) => item.file), [name]);
      assert.match(patches[0]!.patch, /-before\n\+after/);
    }
  });
});

test("inspected external files keep their first baseline through later opaque commands", async () => {
  await fixture(async (t, cwd, outside) => {
    for (const exists of [true, false]) {
      const file = join(outside, exists ? "existing.json" : "new.json");
      if (exists) await writeFile(file, "before\n");
      await t.onTurnStart(cwd);
      await shell(t, cwd, `cat ${quote(file)} 2>/dev/null | head -40`);
      await t.onBashStart("opaque", "node inspect.js", cwd);
      await t.onBashEnd("opaque");
      await t.recordFileChange(file, { fromToolEvent: true });
      await writeFile(file, "after\n");
      await t.finalizeTurn(summary);
      const patch = t.turns().at(-1)!.patches[0]!;
      assert.equal(t.turns().at(-1)!.fileCount, 1);
      assert.equal(patch.baselineUnknown, undefined);
      assert.equal(patch.status, exists ? "modified" : "added");
      assert.equal(patch.deletions, exists ? 1 : 0);
      assert.equal(patch.additions, 1);
    }
    await t.onTurnStart(cwd);
    await t.onBashStart("opaque", "node inspect.js", cwd);
    await t.onBashEnd("opaque");
    await shell(t, cwd, `cat ${quote(join(outside, "existing.json"))}`);
    await t.finalizeTurn(summary);
    assert.deepEqual(t.turns().at(-1)!.patches, []);
  });
});

test("task cards use separate header/body backgrounds and bounded rows without coverage paragraphs", () => {
  const used: string[] = [];
  const colored = {
    fg: (_: string, value: string) => value,
    bold: (value: string) => value,
    bg: (token: string, value: string) => { used.push(token); return `\x1b[48;5;${token === "selectedBg" ? 236 : 235}m${value}\x1b[49m`; },
  } as never;
  const data = { turn: 1, endedAt: new Date().toISOString(), fileCount: 2, summary: { ...summary, issues: ["shell", "tools"] }, patches: [
    makeFilePatch("src/很长的文件名.ts", Buffer.from("before\n"), Buffer.from("after\nextra\n")),
    makeFilePatch("new", null, Buffer.from("new\n")),
  ] };
  for (const language of ["en", "zh-CN"] as const) {
    const card = taskSummary({ ...data, summary: { ...data.summary, language } }, colored)!;
    for (const width of [1, 6, 8, 12, 40, 100]) {
      const rows = card.render(width);
      assert.ok(rows.every((row) => visibleWidth(row) <= width), `${language}: width ${width}`);
      if (width >= 8) {
        const empty = taskSummary({ ...data, fileCount: 0, patches: [], summary: { ...summary, language, issues: [] } }, colored)!;
        for (const row of [...rows, ...empty.render(width)]) {
          if (/^[╭├╰]/.test(row)) assert.doesNotMatch(row, /\x1b\[48;/);
          else assert.match(row, /^│\x1b\[48;5;\d+m.*\x1b\[49m│$/);
        }
      }
    }
    const rendered = card.render(100).join("\n");
    assert.deepEqual(card.render(200), card.render(100));
    assert.ok(card.render(100).every((row) => visibleWidth(row) < 100));
    assert.equal(card.render(100).length, data.fileCount + 6);
    assert.match(rendered, /╭─/);
    assert.match(rendered, /\+3 -1/);
    assert.match(rendered, /\/diff last/);
    assert.doesNotMatch(rendered, /coverage|范围有限|scripts may|自定义工具/);
  }
  const manyPatches = Array.from({ length: 15 }, (_, i) => makeFilePatch(`f${i}.ts`, Buffer.from("a\n"), Buffer.from("b\n")));
  for (const [language, pattern] of [["en", /… and 3 more files/], ["zh-CN", /… 另有 3 个文件/]] as const) {
    const capped = taskSummary({ ...data, fileCount: 15, patches: manyPatches, summary: { ...summary, language, issues: [] } }, colored)!;
    const lines = capped.render(100);
    assert.equal(lines.length, 12 + 1 + 6);
    assert.match(lines.join("\n"), pattern);
  }
  assert.ok(used.includes("selectedBg") && used.includes("customMessageBg"));
});

test("runtime noise is excluded from no-Git scans while explicitly targeted configs remain tracked", async () => {
  await fixture(async (t, cwd) => {
    const directory = join(cwd, ".pi");
    await mkdir(directory);
    await writeFile(join(directory, "runtime"), "before\n");
    await writeFile(join(directory, "config"), "old\n");
    await t.onTurnStart(cwd);
    await writeFile(join(directory, "runtime"), "noise\n");
    await t.recordFileChange(join(directory, "config"), { fromToolEvent: true });
    await writeFile(join(directory, "config"), "new\n");
    await t.finalizeTurn(summary);
    assert.deepEqual(t.turns()[0]!.patches.map((p) => p.file), [".pi/config"]);
    assert.match(t.turns()[0]!.patches[0]!.patch, /-old\n\+new/);
  });
});

test("read-only Pi tasks never collect concurrent process changes, even to observed files", async () => {
  for (const repo of [false, true]) await fixture(async (t, cwd) => {
    const directory = join(cwd, "wechat-passage");
    await mkdir(directory);
    const file = join(directory, "draft.md");
    await writeFile(file, "original\n");
    if (repo) {
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"]]) await exec("git", args, { cwd });
    }
    await t.onTurnStart(cwd);
    t.noteUntrackedTool(); // A fetch tool has no local write target.
    await t.onBashStart("read", `cat ${quote(file)}`, cwd);
    await exec(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'Codex wrote this\\n')", file]);
    await t.onBashEnd("read");
    await t.onBashStart("inspect", "node inspect.js", cwd);
    await exec(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'another Codex file\\n')", join(directory, "new.md")]);
    await t.onBashEnd("inspect");
    await t.finalizeTurn(summary);
    assert.deepEqual(t.turns()[0]!.patches, []);
    assert.deepEqual(await t.sessionPatches(), []);
    if (repo) assert.ok((await Git.diff(cwd, "working")).some((patch) => patch.file === "wechat-passage/draft.md"));
  });
});

test("Pi's own results are frozen before later external writes and unrelated files stay excluded", async () => {
  await fixture(async (t, cwd, outside) => {
    const file = join(outside, "owned");
    await writeFile(file, "original\n");
    await t.onTurnStart(cwd);
    await t.recordFileChange(file, { fromToolEvent: true, observeOnly: true });
    await exec(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'Codex before Pi\\n')", file]);
    await t.recordFileChange(file, { fromToolEvent: true, toolCallId: "write" });
    await writeFile(file, "Pi result\n");
    await t.onToolEnd("write");
    await exec(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'Codex after Pi\\n')", file]);
    await writeFile(join(cwd, "unrelated"), "other process\n");
    await t.finalizeTurn(summary);
    const [patch] = t.turns()[0]!.patches;
    assert.equal(t.turns()[0]!.fileCount, 1);
    assert.match(patch!.patch, /-Codex before Pi\n\+Pi result/);
    assert.ok(!patch!.patch.includes("Codex after Pi"));
    assert.deepEqual((await t.sessionPatches()).map((item) => item.file), [file]);
  });
});

test("same-file interference between Pi writes never produces a precise mixed patch", async () => {
  await fixture(async (t, cwd, outside) => {
    const file = join(outside, "conflict");
    await writeFile(file, "before\n");
    await t.onTurnStart(cwd);
    await t.recordFileChange(file, { fromToolEvent: true, toolCallId: "one" });
    await writeFile(file, "Pi first\n");
    await t.onToolEnd("one");
    await exec(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'external interference\\n')", file]);
    await t.recordFileChange(file, { fromToolEvent: true, toolCallId: "two" });
    await writeFile(file, "Pi second\n");
    await t.onToolEnd("two");
    await t.finalizeTurn(summary);
    const [patch] = t.turns()[0]!.patches;
    assert.equal(patch!.unavailable, true);
    assert.ok(!patch!.patch.includes("external interference"));
    assert.deepEqual(t.turns()[0]!.summary!.issues, ["capture"]);
  });
});

test("large captures keep only endpoint metadata and still recognize net-zero writes", async () => {
  await fixture(async (t, cwd) => {
    const before = Buffer.alloc(MAX_PATCH_BYTES + 1, "x");
    const after = Buffer.alloc(MAX_PATCH_BYTES + 1, "y");
    const write = async (file: string, content: Buffer) => {
      await t.recordFileChange(file, { fromToolEvent: true, toolCallId: file });
      await writeFile(join(cwd, file), content);
      await t.onToolEnd(file);
    };
    for (const file of ["changed", "reverted"]) await writeFile(join(cwd, file), before);
    await t.onTurnStart(cwd);
    await write("changed", after);
    await write("reverted", after);
    await write("reverted", before);
    await writeFile(join(cwd, "changed"), "unrelated later write\n");
    await t.finalizeTurn(summary);
    const files = t.turns()[0]!.patches;
    assert.deepEqual(files.map((item) => item.file), ["changed"]);
    assert.equal(files[0]!.tooLarge, true);
    assert.equal(files[0]!.oldHash, SnapshotStore.hash(before));
    assert.equal(files[0]!.newHash, SnapshotStore.hash(after));
    assert.equal(await t.snapshotStore.get(files[0]!.oldHash!), null);
    assert.equal(await t.snapshotStore.get(files[0]!.newHash!), null);
  });
});

test("session totals do not merge across changes made outside Pi between tasks", async () => {
  await fixture(async (t, cwd, outside) => {
    const file = join(outside, "shared");
    await writeFile(file, "start\n");
    await t.onTurnStart(cwd);
    await t.recordFileChange(file, { fromToolEvent: true, toolCallId: "one" });
    await writeFile(file, "Pi first\n");
    await t.onToolEnd("one");
    await t.finalizeTurn(summary);
    await writeFile(file, "outside change\n");
    await t.onTurnStart(cwd);
    await t.recordFileChange(file, { fromToolEvent: true, toolCallId: "two" });
    await writeFile(file, "Pi second\n");
    await t.onToolEnd("two");
    await t.finalizeTurn(summary);
    const [total] = await t.sessionPatches();
    assert.equal(total!.cumulativeFallback, true);
    assert.equal(total!.patch, t.turns()[1]!.patches[0]!.patch);
    const restored = new Tracker({ appendEntry: () => {} } as never, t.snapshotStore);
    restored.restoreFromSession({ getBranch: () => t.turns().map((data) => ({ type: "custom", customType: CUSTOM_TYPE, data })) as never });
    assert.deepEqual(await restored.sessionPatches(), await t.sessionPatches());
  });
});

test("external tree identities do not merge with similarly named workspace paths", () => {
  const tree = buildFileTree([
    { file: "External files/tmp/file" }, { file: "/tmp/file" }, { file: "tmp/file" },
  ]);
  const rows = flattenFileTree(tree);
  assert.equal(rows.filter((row) => row.externalRoot).length, 1);
  assert.deepEqual(rows.filter((row) => row.fileIndex !== undefined).map((row) => row.fileIndex).sort(), [0, 1, 2]);
  assert.equal(tree.roots.length, 3);
});
