import {
  createDarkTheme,
  createLightTheme,
  type BrandVariants,
  type Theme
} from "@fluentui/react-components";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "tongqi.web.theme.v1";

/**
 * Refined Slate-Indigo 16-stop brand ramp for Tongqi Warm Engineering / Quiet Bento.
 */
export const TONGQI_BRAND: BrandVariants = {
  10: "#0E1129",
  20: "#14193E",
  30: "#1B2256",
  40: "#242B6E",
  50: "#2E3389",
  60: "#3730A3",
  70: "#4338CA",
  80: "#4F46E5",
  90: "#6366F1",
  100: "#818CF8",
  110: "#A5B4FC",
  120: "#B9C5FD",
  130: "#C7D2FE",
  140: "#DBE2FE",
  150: "#E8ECFF",
  160: "#F3F5FF"
};

const TONGQI_FONT_FAMILY =
  '"Segoe UI Variable", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", system-ui, -apple-system, BlinkMacSystemFont, sans-serif';

export const tongqiLightTheme: Theme = {
  ...createLightTheme(TONGQI_BRAND),
  fontFamilyBase: TONGQI_FONT_FAMILY,
  borderRadiusMedium: "10px",
  borderRadiusLarge: "14px",
  borderRadiusXLarge: "16px",

  colorNeutralBackground1: "#FFFFFF",
  colorNeutralBackground1Hover: "#F8F9FB",
  colorNeutralBackground1Pressed: "#F1F4F8",
  colorNeutralBackground1Selected: "#F1F4F8",
  colorNeutralBackground2: "#F6F7F9",
  colorNeutralBackground2Hover: "#EEF1F6",
  colorNeutralBackground2Pressed: "#E5EAF1",
  colorNeutralBackground2Selected: "#E5EAF1",
  colorNeutralBackground3: "#F8F9FB",
  colorNeutralBackground3Hover: "#F1F4F8",
  colorNeutralBackground4: "#F1F4F8",
  colorNeutralBackground5: "#E8ECF2",
  colorNeutralBackground6: "#E2E8F0",

  colorNeutralForeground1: "#0F172A",
  colorNeutralForeground2: "#475569",
  colorNeutralForeground3: "#64748B",
  colorNeutralForeground4: "#94A3B8",

  colorNeutralStroke1: "rgba(15, 23, 42, 0.12)",
  colorNeutralStroke1Hover: "rgba(15, 23, 42, 0.18)",
  colorNeutralStroke1Pressed: "rgba(15, 23, 42, 0.24)",
  colorNeutralStroke1Selected: "rgba(15, 23, 42, 0.2)",
  colorNeutralStroke2: "rgba(15, 23, 42, 0.06)",
  colorNeutralStroke3: "rgba(15, 23, 42, 0.04)",
  colorNeutralStrokeAccessible: "rgba(15, 23, 42, 0.22)",

  colorBrandBackground: "#4F46E5",
  colorBrandBackgroundHover: "#4338CA",
  colorBrandBackgroundPressed: "#3730A3",
  colorBrandBackgroundSelected: "#4338CA",
  colorBrandBackground2: "rgba(79, 70, 229, 0.09)",
  colorBrandBackground2Hover: "rgba(79, 70, 229, 0.14)",
  colorBrandBackground2Pressed: "rgba(79, 70, 229, 0.18)",
  colorBrandForeground1: "#4338CA",
  colorBrandForeground2: "#3730A3",
  colorBrandForegroundLink: "#4F46E5",
  colorBrandForegroundLinkHover: "#4338CA",
  colorBrandStroke1: "#4F46E5",
  colorBrandStroke2: "rgba(79, 70, 229, 0.24)",
  colorStrokeFocus2: "#4F46E5",

  colorStatusSuccessBackground1: "rgba(22, 163, 74, 0.1)",
  colorStatusSuccessForeground1: "#15803D",
  colorStatusSuccessBorder1: "rgba(22, 163, 74, 0.22)",
  colorStatusWarningBackground1: "rgba(217, 119, 6, 0.11)",
  colorStatusWarningForeground1: "#B45309",
  colorStatusWarningBorder1: "rgba(217, 119, 6, 0.24)",
  colorStatusDangerBackground1: "rgba(220, 38, 38, 0.09)",
  colorStatusDangerForeground1: "#B91C1C",
  colorStatusDangerBorder1: "rgba(220, 38, 38, 0.22)",

  shadow2: "0 1px 2px rgba(15, 23, 42, 0.04)",
  shadow4: "0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 12px rgba(15, 23, 42, 0.03)",
  shadow8: "0 2px 6px rgba(15, 23, 42, 0.05), 0 10px 24px rgba(15, 23, 42, 0.05)",
  shadow16: "0 16px 40px rgba(15, 23, 42, 0.12), 0 2px 8px rgba(15, 23, 42, 0.06)"
};

export const tongqiDarkTheme: Theme = {
  ...createDarkTheme(TONGQI_BRAND),
  fontFamilyBase: TONGQI_FONT_FAMILY,
  borderRadiusMedium: "10px",
  borderRadiusLarge: "14px",
  borderRadiusXLarge: "16px",

  colorNeutralBackground1: "#15181C",
  colorNeutralBackground1Hover: "#1B1F25",
  colorNeutralBackground1Pressed: "#21262E",
  colorNeutralBackground1Selected: "#21262E",
  colorNeutralBackground2: "#0D0F12",
  colorNeutralBackground2Hover: "#15181C",
  colorNeutralBackground2Pressed: "#1B1F25",
  colorNeutralBackground2Selected: "#1B1F25",
  colorNeutralBackground3: "#1B1F25",
  colorNeutralBackground3Hover: "#21262E",
  colorNeutralBackground4: "#21262E",
  colorNeutralBackground5: "#272D36",
  colorNeutralBackground6: "#2E3540",

  colorNeutralForeground1: "#F1F5F9",
  colorNeutralForeground2: "#94A3B8",
  colorNeutralForeground3: "#64748B",
  colorNeutralForeground4: "#475569",

  colorNeutralStroke1: "rgba(255, 255, 255, 0.12)",
  colorNeutralStroke1Hover: "rgba(255, 255, 255, 0.18)",
  colorNeutralStroke1Pressed: "rgba(255, 255, 255, 0.24)",
  colorNeutralStroke1Selected: "rgba(255, 255, 255, 0.2)",
  colorNeutralStroke2: "rgba(255, 255, 255, 0.06)",
  colorNeutralStroke3: "rgba(255, 255, 255, 0.04)",
  colorNeutralStrokeAccessible: "rgba(255, 255, 255, 0.22)",

  colorBrandBackground: "#4F46E5",
  colorBrandBackgroundHover: "#6366F1",
  colorBrandBackgroundPressed: "#4338CA",
  colorBrandBackgroundSelected: "#6366F1",
  colorBrandBackground2: "rgba(129, 140, 248, 0.16)",
  colorBrandBackground2Hover: "rgba(129, 140, 248, 0.22)",
  colorBrandBackground2Pressed: "rgba(129, 140, 248, 0.28)",
  colorBrandForeground1: "#818CF8",
  colorBrandForeground2: "#A5B4FC",
  colorBrandForegroundLink: "#818CF8",
  colorBrandForegroundLinkHover: "#A5B4FC",
  colorBrandStroke1: "#818CF8",
  colorBrandStroke2: "rgba(129, 140, 248, 0.28)",
  colorStrokeFocus2: "#818CF8",

  colorStatusSuccessBackground1: "rgba(74, 222, 128, 0.13)",
  colorStatusSuccessForeground1: "#86EFAC",
  colorStatusSuccessBorder1: "rgba(74, 222, 128, 0.24)",
  colorStatusWarningBackground1: "rgba(251, 191, 36, 0.14)",
  colorStatusWarningForeground1: "#FCD34D",
  colorStatusWarningBorder1: "rgba(251, 191, 36, 0.26)",
  colorStatusDangerBackground1: "rgba(248, 113, 113, 0.14)",
  colorStatusDangerForeground1: "#FCA5A5",
  colorStatusDangerBorder1: "rgba(248, 113, 113, 0.26)",

  shadow2: "0 1px 2px rgba(0, 0, 0, 0.24)",
  shadow4: "0 1px 2px rgba(0, 0, 0, 0.28), 0 4px 14px rgba(0, 0, 0, 0.2)",
  shadow8: "0 4px 10px rgba(0, 0, 0, 0.34), 0 12px 28px rgba(0, 0, 0, 0.26)",
  shadow16: "0 20px 48px rgba(0, 0, 0, 0.52), 0 4px 14px rgba(0, 0, 0, 0.32)"
};

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function resolveTheme(
  preference: ThemePreference,
  systemPrefersDark: boolean
): ResolvedTheme {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  return systemPrefersDark ? "dark" : "light";
}

/**
 * Compact inline script injected in <head> to apply the resolved theme before
 * first paint, preventing SSR flash on light/dark mismatch.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var p=localStorage.getItem("${THEME_STORAGE_KEY}");var d=p==="dark"||(p!=="light"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=document.documentElement;r.dataset.theme=d?"dark":"light";r.style.colorScheme=d?"dark":"light";}catch(e){}})();`;
