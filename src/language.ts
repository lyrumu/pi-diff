import { visibleWidth } from "@earendil-works/pi-tui";

export type Language = "en" | "zh-CN";
export type LocalizedText = string | ((language: Language) => string);

export function localize(text: LocalizedText, language: Language): string {
  return typeof text === "function" ? text(language) : text;
}

function fitFooterSegments(segments: readonly string[], maxWidth?: number): string {
  if (maxWidth === undefined || segments.length <= 2) return segments.join(" · ");
  let out = segments[0]!;
  let used = visibleWidth(out);
  for (let i = 1; i < segments.length; i++) {
    const part = segments[i]!;
    const nextWidth = visibleWidth(part) + 3;
    // Always keep at least the first two segments (language + focus).
    if (i >= 2 && used + nextWidth > maxWidth) break;
    out += " · " + part;
    used += nextWidth;
  }
  return out;
}

const en = {
  lastTurn: "Last turn",
  turn: (turn: number) => `Last turn · Turn ${turn}`,
  session: "Session total",
  unstaged: "Unstaged",
  working: "Uncommitted",
  branch: "All branch changes",
  files: "Files",
  externalFiles: "External files",
  fileCount: (count: number) => `${count} ${count === 1 ? "file" : "files"}`,
  moreFiles: (count: number) => `… and ${count} more ${count === 1 ? "file" : "files"}`,
  switchView: "[Switch view]",
  showFiles: "[Show files]",
  dragDivider: "↔ Drag to resize",
  unifiedOnly: "[Unified only]",
  fixedUnified: "Unified view (added/deleted file)",
  unified: "Unified view",
  split: "Split view",
  wrap: "Auto wrap",
  foldedLines: (count: number) => `⋯ ${count} unchanged lines · Click to expand`,
  expandContext: "[Expand all]",
  foldContext: "[Fold context]",
  changeProgress: (current: number | undefined, total: number) =>
    current === undefined ? `${total} ${total === 1 ? "change" : "changes"}` : `Change ${current}/${total}`,
  noFileToSwitch: "No file to switch views",
  tooNarrow: "Diff pane too narrow; widen the terminal for split view",
  noChanges: "No file changes",
  unavailable: "File contents unavailable",
  binary: "Binary file changed",
  tooLarge: "Diff exceeds the 10 MB limit",
  deletedUnknown: "File deleted; previous contents unknown",
  noPatch: "No diff content available for this file",
  noTextChanges: "No text changes (empty file or metadata-only change)",
  baselineUnknown: "Previous contents unknown",
  cumulativeFallback: "Showing last turn only; session total could not be fully restored",
  noHistory: "No valid change records in this old session; past changes unavailable",
  noTurns: "No turn records; only tasks after enabling the extension are recorded",
  emptyTurn: "No file changes in this turn",
  unavailableTotal: "No usable history; complete session total unavailable",
  emptySession: "No cumulative changes in this session",
  incompleteHistory: "History incomplete",
  taskChanges: "This task's changes",
  taskAborted: "Interrupted",
  noChangesDetected: "No file changes detected",
  noChangesLimited: "No recorded changes",
  taskReview: "View changes  /diff last",
  summaryRequiresUpgrade: "pi-diff: upgrade to a host with entry rendering for automatic task receipts. /diff remains available.",
  trackingIssue: (issue: "shell" | "scan" | "capture" | "tools") => ({
    shell: "Some shell write targets were not identified and were not included.",
    scan: "Tracking incomplete: a workspace scan failed; some changes may be missing.",
    capture: "A target could not be captured reliably or another write interrupted its contents.",
    tools: "Custom tools without identifiable write events are not included.",
  })[issue],
  loading: "Loading changes…",
  loadFailed: (error: string) => `Failed to load: ${error}`,
  requiresTui: "pi-diff requires an interactive TUI",
  error: (error: string) => `pi-diff: ${error}`,
  footer: (fixed: boolean, focus: "tree" | "diff", maxWidth?: number) => fitFooterSegments([
    "l/L 中文",
    `[/] Focus: ${focus === "tree" ? "Files" : "Diff"}`,
    ...(focus === "diff" ? ["n/p Changes"] : []),
    "Tab Scope",
    fixed ? "A/D Unified only" : "v/V Layout",
    `j/k ${focus === "tree" ? "Files" : "Scroll"}`,
    "Esc/q Close",
  ], maxWidth),
};

export const messages: Record<Language, typeof en> = {
  en,
  "zh-CN": {
    lastTurn: "最近一轮",
    turn: (turn) => `最近一轮 · 第 ${turn} 轮`,
    session: "会话累计",
    unstaged: "未暂存",
    working: "未提交",
    branch: "分支全部改动",
    files: "文件",
    externalFiles: "项目外文件",
    fileCount: (count) => `${count} 个文件`,
    moreFiles: (count) => `… 另有 ${count} 个文件`,
    switchView: "[切换视图]",
    showFiles: "[展开文件树]",
    dragDivider: "↔ 拖动调整宽度",
    unifiedOnly: "[仅合并视图]",
    fixedUnified: "合并视图（新增/删除文件）",
    unified: "合并视图",
    split: "拆分视图",
    wrap: "自动换行",
    foldedLines: (count) => `⋯ 已折叠 ${count} 行未修改内容 · 点击展开`,
    expandContext: "[展开全部]",
    foldContext: "[折叠上下文]",
    changeProgress: (current, total) => current === undefined ? `${total} 处改动` : `改动 ${current}/${total}`,
    noFileToSwitch: "没有可切换的文件",
    tooNarrow: "右侧宽度不足，请拉宽终端后切换拆分视图",
    noChanges: "没有文件改动",
    unavailable: "文件内容不可用",
    binary: "二进制文件已改变",
    tooLarge: "差异超过 10MB 上限",
    deletedUnknown: "文件已删除；修改前内容未知",
    noPatch: "此文件没有可用的差异内容",
    noTextChanges: "没有文本变化（空文件或仅元数据变化）",
    baselineUnknown: "修改前内容未知",
    cumulativeFallback: "仅显示最后一轮，累计无法完整恢复",
    noHistory: "旧会话没有有效的改动记录，无法展示当时变化",
    noTurns: "没有轮次记录；仅记录插件启用后的任务",
    emptyTurn: "本轮没有文件改动",
    unavailableTotal: "没有可用的历史改动，无法展示完整累计",
    emptySession: "当前会话没有累计改动",
    incompleteHistory: "历史记录不完整",
    taskChanges: "本次任务变更",
    taskAborted: "任务已中止",
    noChangesDetected: "未检测到文件变更",
    noChangesLimited: "没有已记录的变更",
    taskReview: "查看变更  /diff last",
    summaryRequiresUpgrade: "pi-diff：自动任务摘要需要支持记录渲染的宿主。/diff 仍可使用。",
    trackingIssue: (issue) => ({
      shell: "部分 Shell 写入目标无法识别，未收录未确认的文件。",
      scan: "追踪不完整：目录扫描失败，可能遗漏变更。",
      capture: "部分目标无法可靠捕获，或两次写入之间发生了内容冲突。",
      tools: "缺少可识别写入事件的自定义工具未计入任务。",
    })[issue],
    loading: "正在加载改动…",
    loadFailed: (error) => `加载失败：${error}`,
    requiresTui: "pi-diff 需要在交互式 TUI 中使用",
    error: (error) => `pi-diff：${error}`,
    footer: (fixed, focus, maxWidth) => fitFooterSegments([
      "l/L English",
      `[/] 焦点：${focus === "tree" ? "文件树" : "内容"}`,
      ...(focus === "diff" ? ["n/p 跳转"] : []),
      "Tab 范围",
      fixed ? "A/D 仅合并" : "v/V 布局",
      `j/k ${focus === "tree" ? "文件" : "滚动"}`,
      "Esc/q 关闭",
    ], maxWidth),
  },
};
