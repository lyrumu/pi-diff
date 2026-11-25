import { Box, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { isTurnDiffData } from "../store.ts";
import { messages, type Language } from "../language.ts";
import { displayText } from "./text.ts";

export const MAX_SUMMARY_FILES = 12;

/** Render the persisted result, never current disk state or tool-operation totals. */
export function taskSummary(data: unknown, theme: Theme, language: Language = "en"): Component | undefined {
  if (!isTurnDiffData(data)) return undefined;
  const text = messages[data.summary?.language ?? language];
  const title = `${text.taskChanges} · ${text.fileCount(data.fileCount)}${data.summary?.aborted ? ` · ${text.taskAborted}` : ""}`;
  const exact = data.patches.every((file) => !file.baselineUnknown && !file.unavailable && !file.tooLarge && !file.binary);
  const counts = (added: number, deleted: number) => `${theme.fg("success", `+${added}`)} ${theme.fg("error", `-${deleted}`)}`;
  const total = data.fileCount && exact ? counts(
    data.patches.reduce((sum, file) => sum + file.additions, 0),
    data.patches.reduce((sum, file) => sum + file.deletions, 0),
  ) : "";
  const visiblePatches = data.patches.slice(0, MAX_SUMMARY_FILES);
  const hiddenCount = Math.max(0, data.patches.length - visiblePatches.length);
  const rows = visiblePatches.map((file): [string, string] => {
    const color = file.status === "added" ? "success" : file.status === "deleted" ? "error" : "muted";
    const unknown = file.unavailable || file.baselineUnknown;
    const status = unknown ? "?" : file.status === "added" ? "A" : file.status === "deleted" ? "D" : "M";
    const detail = unknown || file.tooLarge ? theme.fg("muted", "—") : file.binary ? theme.fg("muted", text.binary) : counts(file.additions, file.deletions);
    const mode = file.oldMode && file.newMode && file.oldMode !== file.newMode ? ` · ${file.oldMode} → ${file.newMode}` : "";
    return [`${theme.fg(color, status)}  ${displayText(file.file)}${mode}`, detail];
  });
  if (hiddenCount > 0) rows.push([theme.fg("muted", text.moreFiles(hiddenCount)), ""]);
  const empty = data.summary?.issues.length ? text.noChangesLimited : text.noChangesDetected;
  const naturalWidth = Math.max(
    visibleWidth(title) + (total ? visibleWidth(total) + 2 : 0),
    visibleWidth(text.taskReview),
    rows.length ? 0 : visibleWidth(empty),
    ...rows.map(([left, right]) => visibleWidth(left) + (right ? visibleWidth(right) + 2 : 0)),
  ) + 4;
  return {
    invalidate() {},
    render(width) {
      if (width < 8) return [truncateToWidth(title, Math.max(0, width), "")];
      const inner = Math.min(width, naturalWidth) - 2;
      const content = Math.max(1, inner - 2);
      const pair = (left: string, right: string) => {
        if (!right) return truncateToWidth(left, content);
        if (visibleWidth(right) + 3 >= content) return `${left}\n${right}`;
        const label = truncateToWidth(left, content - visibleWidth(right) - 2);
        return label + " ".repeat(content - visibleWidth(label) - visibleWidth(right)) + right;
      };
      const header = new Box(1, 0, (line) => theme.bg("selectedBg", line));
      header.addChild(new Text(pair(theme.bold(title), total), 0, 0));
      const body = new Box(1, 0, (line) => theme.bg("customMessageBg", line));
      if (!data.fileCount) body.addChild(new Text(theme.fg("muted", empty), 0, 0));
      for (const [left, right] of rows) body.addChild(new Text(pair(left, right), 0, 0));
      const footer = new Box(1, 0, (line) => theme.bg("customMessageBg", line));
      footer.addChild(new Text(theme.fg("muted", text.taskReview), 0, 0));
      const border = (left: string, right: string) => theme.fg("borderMuted", left + "─".repeat(inner) + right);
      const sides = (line: string) => theme.fg("borderMuted", "│") + line + theme.fg("borderMuted", "│");
      return [border("╭", "╮"), ...header.render(inner).map(sides), border("├", "┤"),
        ...body.render(inner).map(sides), border("├", "┤"), ...footer.render(inner).map(sides), border("╰", "╯")];
    },
  };
}
