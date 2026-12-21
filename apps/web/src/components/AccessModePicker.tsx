"use client";

import { Body1, Caption1 } from "@fluentui/react-components";
import { CheckmarkCircle20Filled } from "@fluentui/react-icons";
import { ACCESS_MODE_META, ACCESS_MODES, accessModePillClass, type AccessMode } from "@/lib/access";

interface AccessModePickerProps {
  value: AccessMode;
  onChange: (mode: AccessMode) => void;
  disabled?: boolean;
  label?: string;
}

export function AccessModePicker({
  value,
  onChange,
  disabled = false,
  label = "站点访问模式"
}: AccessModePickerProps) {
  return (
    <div
      className="tq-mode-grid"
      role="radiogroup"
      aria-label={label}
      data-testid="access-mode-picker"
    >
      {ACCESS_MODES.map((mode) => {
        const meta = ACCESS_MODE_META[mode];
        const selected = value === mode;
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={selected}
            data-testid={`access-mode-option-${mode}`}
            data-selected={selected ? "true" : "false"}
            disabled={disabled}
            className="tq-mode-card"
            onClick={() => onChange(mode)}
          >
            <div className="tq-row-between" style={{ width: "100%", alignItems: "flex-start" }}>
              <div className="tq-row" style={{ gap: 8 }}>
                <strong style={{ fontSize: 15, color: "var(--tq-text)" }}>{meta.label}</strong>
                <span className={accessModePillClass(mode)}>{meta.shortBadge}</span>
              </div>
              {selected ? (
                <CheckmarkCircle20Filled
                  aria-hidden="true"
                  style={{ color: "var(--tq-accent)", flexShrink: 0 }}
                />
              ) : null}
            </div>

            <Body1 className="tq-secondary" style={{ fontSize: 13, lineHeight: 1.55, textAlign: "left" }}>
              {meta.description}
            </Body1>

            <div className="tq-mode-rules">
              <Caption1 className="tq-text-main" style={{ fontSize: 12, lineHeight: 1.45 }}>
                • {meta.newLoginSummary}
              </Caption1>
              <Caption1 className="tq-secondary" style={{ fontSize: 12, lineHeight: 1.45 }}>
                • {meta.repoAddSummary}
              </Caption1>
            </div>
          </button>
        );
      })}
    </div>
  );
}
