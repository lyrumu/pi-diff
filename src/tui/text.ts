import { backgroundAnsi, mixColors, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";

export type TuiHost = Pick<TUI, "terminal" | "requestRender">;

/** File names and source text must not become terminal control sequences. */
export function displayText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, (char) => {
    if (char === "\t") return "    ";
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    return `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`;
  });
}

export const fit = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), "", true);

export const fitEllipsis = (text: string, width: number) =>
  width <= 1 ? fit(text, width) : truncateToWidth(text, width, "…", true);

/** Resolve an optional theme foreground token with a safe fallback for minimal/mock themes. */
export function safeFg(theme: Theme, token: ThemeColor, fallback: ThemeColor, text: string): string {
  try {
    return theme.fg(token, text);
  } catch {
    return theme.fg(fallback, text);
  }
}

/** Resolve an optional theme background token, returning plain text if unavailable. */
export function safeBg(theme: Theme, token: ThemeBg, text: string): string {
  try {
    return theme.bg(token, text);
  } catch {
    return text;
  }
}

export function safeFgAnsi(theme: Theme, token: ThemeColor, fallback?: ThemeColor): string {
  if (typeof theme.getFgAnsi !== "function") return "";
  try {
    return theme.getFgAnsi(token);
  } catch {
    if (!fallback) return "";
    try {
      return theme.getFgAnsi(fallback);
    } catch {
      return "";
    }
  }
}

export function safeBgAnsi(theme: Theme, token: ThemeBg): string {
  if (typeof theme.getBgAnsi !== "function") return "";
  try {
    return theme.getBgAnsi(token);
  } catch {
    return "";
  }
}

/** Mix a diff row background toward its semantic accent to highlight intra-line changed spans. */
export function emphasisBgAnsi(theme: Theme, bgToken: ThemeBg, accentToken: ThemeColor): string {
  try {
    const bg = theme.colors?.[bgToken];
    const accent = theme.colors?.[accentToken];
    const mode = typeof theme.getColorMode === "function" ? theme.getColorMode() : undefined;
    if (!bg || !accent || !mode) return "";
    const ratio = theme.appearance === "light" ? 0.18 : 0.24;
    return backgroundAnsi(mixColors(bg, accent, ratio, "oklch"), mode);
  } catch {
    return "";
  }
}
