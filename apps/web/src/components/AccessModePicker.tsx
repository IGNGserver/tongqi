"use client";

import { CheckmarkCircle20Filled } from "@fluentui/react-icons";
import { ACCESS_MODE_META, ACCESS_MODES, type AccessMode } from "@/lib/access";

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
            tabIndex={selected ? 0 : -1}
            onKeyDown={(e) => {
              const keys = ["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"];
              if (!keys.includes(e.key)) return;
              e.preventDefault();
              const delta = keys.indexOf(e.key) < 2 ? 1 : -1;
              const n = ACCESS_MODES.length;
              const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1
                : (ACCESS_MODES.indexOf(mode) + n + delta) % n;
              onChange(ACCESS_MODES[next]);
              e.currentTarget.parentElement?.querySelectorAll("button")[next].focus();
            }}
            onClick={() => onChange(mode)}
          >
            <span className="tq-stack-xs">
              <strong>{meta.label}</strong>
              <span className="tq-secondary">{meta.newLoginSummary}，{meta.repoAddSummary}。</span>
            </span>
            {selected && <CheckmarkCircle20Filled aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
}
