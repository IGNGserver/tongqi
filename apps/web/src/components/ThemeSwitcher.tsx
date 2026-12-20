"use client";

import React, { useRef } from "react";
import {
  Desktop20Regular,
  WeatherMoon20Regular,
  WeatherSunny20Regular
} from "@fluentui/react-icons";
import { useThemeMode, type ThemePreference } from "./FluentProviderShell";

interface ThemeOption {
  value: ThemePreference;
  label: string;
  ariaLabel: string;
  Icon: React.ComponentType<{ className?: string; style?: React.CSSProperties; "aria-hidden"?: boolean }>;
}

const THEME_OPTIONS: readonly ThemeOption[] = [
  {
    value: "system",
    label: "Auto",
    ariaLabel: "跟随系统主题 (Auto)",
    Icon: Desktop20Regular
  },
  {
    value: "light",
    label: "浅色",
    ariaLabel: "浅色模式",
    Icon: WeatherSunny20Regular
  },
  {
    value: "dark",
    label: "深色",
    ariaLabel: "深色模式",
    Icon: WeatherMoon20Regular
  }
];

export interface ThemeSwitcherProps {
  compact?: boolean;
}

export function ThemeSwitcher({ compact = false }: ThemeSwitcherProps) {
  const { preference, setPreference } = useThemeMode();
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (index + 1) % THEME_OPTIONS.length;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (index - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = THEME_OPTIONS.length - 1;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    const target = THEME_OPTIONS[nextIndex];
    setPreference(target.value);
    btnRefs.current[nextIndex]?.focus();
  }

  return (
    <div
      className="tq-theme-switcher"
      role="radiogroup"
      aria-label="主题模式"
      data-compact={compact ? "true" : "false"}
      style={{
        display: "inline-flex",
        alignItems: "center",
        flexShrink: 0
      }}
    >
      {THEME_OPTIONS.map((opt, idx) => {
        const active = preference === opt.value;
        const Icon = opt.Icon;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={opt.ariaLabel}
            title={opt.ariaLabel}
            tabIndex={active ? 0 : -1}
            className="tq-theme-option"
            data-active={active ? "true" : "false"}
            onClick={() => setPreference(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            style={
              compact
                ? {
                    paddingLeft: 8,
                    paddingRight: 8,
                    minWidth: 30
                  }
                : undefined
            }
          >
            <Icon
              aria-hidden
              style={{
                width: 15,
                height: 15,
                flexShrink: 0
              }}
            />
            <span className={compact ? "sr-only" : undefined}>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
