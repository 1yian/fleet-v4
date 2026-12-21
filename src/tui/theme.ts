import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveFleetHome } from "../config/home.ts";
import { SyntaxStyle, type BorderCharacters, type NativeResourceOwner, type ThemeTokenStyle } from "@opentui/core";

export type ThemeId = "opencode" | "tokyonight" | "catppuccin" | "gruvbox";

const themePath = join(resolveFleetHome(), "tui-theme");

export function loadTheme(): ThemeId {
  try {
    const id = readFileSync(themePath, "utf8").trim();
    return THEME_LIST.find(theme => theme.id === id)?.id ?? "opencode";
  } catch {
    return "opencode";
  }
}

export function saveTheme(id: ThemeId) {
  mkdirSync(resolveFleetHome(), { recursive: true });
  const temp = `${themePath}.${process.pid}`;
  writeFileSync(temp, id);
  renameSync(temp, themePath);
}

export interface FleetTheme {
  readonly id: ThemeId;
  readonly name: string;
  readonly background: string;
  readonly backgroundPanel: string;
  readonly backgroundElement: string;
  readonly backgroundMenu: string;
  readonly text: string;
  readonly textMuted: string;
  readonly textDim: string;
  readonly primary: string;
  readonly primaryText: string;
  readonly secondary: string;
  readonly accent: string;
  readonly success: string;
  readonly warning: string;
  readonly error: string;
  readonly info: string;
  readonly border: string;
  readonly borderActive: string;
  readonly borderSubtle: string;
  readonly scrollbar: string;
  readonly diffAdded: string;
  readonly diffRemoved: string;
  readonly diffContext: string;
  readonly diffAddedBg: string;
  readonly diffRemovedBg: string;
  readonly diffContextBg: string;
  readonly diffLineNumber: string;
  readonly diffAddedLineNumberBg: string;
  readonly diffRemovedLineNumberBg: string;
}

export const THEMES: Record<ThemeId, FleetTheme> = {
  opencode: {
    id: "opencode",
    name: "OpenCode",
    background: "#0a0a0a",
    backgroundPanel: "#141414",
    backgroundElement: "#1e1e1e",
    backgroundMenu: "#282828",
    text: "#eeeeee",
    textMuted: "#808080",
    textDim: "#606060",
    primary: "#fab283",
    primaryText: "#0a0a0a",
    secondary: "#5c9cf5",
    accent: "#9d7cd8",
    success: "#7fd88f",
    warning: "#f5a742",
    error: "#e06c75",
    info: "#56b6c2",
    border: "#484848",
    borderActive: "#606060",
    borderSubtle: "#282828",
    scrollbar: "#323232",
    diffAdded: "#4fd6be",
    diffRemoved: "#c53b53",
    diffContext: "#828bb8",
    diffAddedBg: "#20303b",
    diffRemovedBg: "#37222c",
    diffContextBg: "#141414",
    diffLineNumber: "#606060",
    diffAddedLineNumberBg: "#1b2b34",
    diffRemovedLineNumberBg: "#2d1f26",
  },
  tokyonight: {
    id: "tokyonight",
    name: "Tokyo Night",
    background: "#1a1b26",
    backgroundPanel: "#16161e",
    backgroundElement: "#24283b",
    backgroundMenu: "#292e42",
    text: "#c0caf5",
    textMuted: "#565f89",
    textDim: "#414868",
    primary: "#7aa2f7",
    primaryText: "#15161e",
    secondary: "#bb9af7",
    accent: "#7dcfff",
    success: "#9ece6a",
    warning: "#e0af68",
    error: "#f7768e",
    info: "#2ac3de",
    border: "#3b4261",
    borderActive: "#7aa2f7",
    borderSubtle: "#24283b",
    scrollbar: "#3b4261",
    diffAdded: "#9ece6a",
    diffRemoved: "#f7768e",
    diffContext: "#565f89",
    diffAddedBg: "#1f2e2b",
    diffRemovedBg: "#33222c",
    diffContextBg: "#16161e",
    diffLineNumber: "#565f89",
    diffAddedLineNumberBg: "#1a2624",
    diffRemovedLineNumberBg: "#2a1c24",
  },
  catppuccin: {
    id: "catppuccin",
    name: "Catppuccin Mocha",
    background: "#1e1e2e",
    backgroundPanel: "#181825",
    backgroundElement: "#313244",
    backgroundMenu: "#45475a",
    text: "#cdd6f4",
    textMuted: "#7f849c",
    textDim: "#585b70",
    primary: "#89b4fa",
    primaryText: "#11111b",
    secondary: "#cba6f7",
    accent: "#f5c2e7",
    success: "#a6e3a1",
    warning: "#f9e2af",
    error: "#f38ba8",
    info: "#94e2d5",
    border: "#45475a",
    borderActive: "#89b4fa",
    borderSubtle: "#313244",
    scrollbar: "#45475a",
    diffAdded: "#a6e3a1",
    diffRemoved: "#f38ba8",
    diffContext: "#7f849c",
    diffAddedBg: "#20332b",
    diffRemovedBg: "#38222e",
    diffContextBg: "#181825",
    diffLineNumber: "#6c7086",
    diffAddedLineNumberBg: "#1c2b25",
    diffRemovedLineNumberBg: "#2e1c26",
  },
  gruvbox: {
    id: "gruvbox",
    name: "Gruvbox Dark",
    background: "#1d2021",
    backgroundPanel: "#282828",
    backgroundElement: "#32302f",
    backgroundMenu: "#3c3836",
    text: "#ebdbb2",
    textMuted: "#a89984",
    textDim: "#665c54",
    primary: "#fe8019",
    primaryText: "#1d2021",
    secondary: "#83a598",
    accent: "#d3869b",
    success: "#b8bb26",
    warning: "#fabd2f",
    error: "#fb4934",
    info: "#8ec07c",
    border: "#504945",
    borderActive: "#7c6f64",
    borderSubtle: "#3c3836",
    scrollbar: "#504945",
    diffAdded: "#b8bb26",
    diffRemoved: "#fb4934",
    diffContext: "#a89984",
    diffAddedBg: "#2b301c",
    diffRemovedBg: "#3b201e",
    diffContextBg: "#282828",
    diffLineNumber: "#7c6f64",
    diffAddedLineNumberBg: "#242817",
    diffRemovedLineNumberBg: "#301a18",
  },
};

export const THEME_LIST: readonly FleetTheme[] = [
  THEMES.opencode,
  THEMES.tokyonight,
  THEMES.catppuccin,
  THEMES.gruvbox,
];

export const EmptyBorder: BorderCharacters = {
  topLeft: "",
  bottomLeft: "",
  vertical: "",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
};

export const SplitBorderChars: BorderCharacters = {
  ...EmptyBorder,
  vertical: "┃",
};

export const PromptLeftCapChars: BorderCharacters = {
  ...EmptyBorder,
  vertical: "╹",
};

export const PromptBottomHalfChars: BorderCharacters = {
  ...EmptyBorder,
  horizontal: "▀",
};

export const ThinRuleChars: BorderCharacters = {
  ...EmptyBorder,
  horizontal: "─",
};

export const OPENCODE_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export const OPENCODE_BLOCK_FRAMES = [
  "⬝⬝⬝⬝⬝⬝",
  "■⬝⬝⬝⬝⬝",
  "■■⬝⬝⬝⬝",
  "⬝■■⬝⬝⬝",
  "⬝⬝■■⬝⬝",
  "⬝⬝⬝■■⬝",
  "⬝⬝⬝⬝■■",
  "⬝⬝⬝⬝⬝■",
  "⬝⬝⬝⬝■■",
  "⬝⬝⬝■■⬝",
  "⬝⬝■■⬝⬝",
  "⬝■■⬝⬝⬝",
  "■■⬝⬝⬝⬝",
  "■⬝⬝⬝⬝⬝",
] as const;

export function createSyntaxStyle(theme: FleetTheme, owner: NativeResourceOwner): SyntaxStyle {
  const rules: ThemeTokenStyle[] = [
    { scope: ["default"], style: { foreground: theme.text } },
    { scope: ["comment", "comment.documentation"], style: { foreground: theme.textMuted, italic: true } },
    { scope: ["string", "symbol", "character"], style: { foreground: theme.success } },
    { scope: ["number", "boolean", "constant", "float"], style: { foreground: theme.warning } },
    { scope: ["keyword", "keyword.return", "keyword.conditional", "keyword.repeat", "keyword.import", "keyword.export"], style: { foreground: theme.accent, italic: true } },
    { scope: ["function", "function.method", "function.call", "constructor"], style: { foreground: theme.secondary } },
    { scope: ["type", "type.definition", "class", "namespace", "module"], style: { foreground: theme.warning } },
    { scope: ["variable", "variable.parameter", "property", "field"], style: { foreground: theme.text } },
    { scope: ["operator", "punctuation", "punctuation.bracket", "punctuation.delimiter"], style: { foreground: theme.textMuted } },
    { scope: ["markup.heading", "markup.heading.1", "markup.heading.2", "markup.heading.3", "markup.heading.4"], style: { foreground: theme.primary, bold: true } },
    { scope: ["markup.bold", "markup.strong"], style: { foreground: theme.text, bold: true } },
    { scope: ["markup.italic"], style: { foreground: theme.text, italic: true } },
    { scope: ["markup.list"], style: { foreground: theme.primary } },
    { scope: ["markup.quote"], style: { foreground: theme.textMuted, italic: true } },
    { scope: ["markup.raw", "markup.raw.block"], style: { foreground: theme.info } },
    { scope: ["markup.raw.inline"], style: { foreground: theme.info, background: theme.backgroundElement } },
    { scope: ["markup.link", "markup.link.url", "markup.link.label"], style: { foreground: theme.secondary, underline: true } },
    { scope: ["diff.plus"], style: { foreground: theme.diffAdded, background: theme.diffAddedBg } },
    { scope: ["diff.minus"], style: { foreground: theme.diffRemoved, background: theme.diffRemovedBg } },
    { scope: ["diff.delta"], style: { foreground: theme.diffContext, background: theme.diffContextBg } },
  ];
  return SyntaxStyle.fromTheme(rules, owner);
}
