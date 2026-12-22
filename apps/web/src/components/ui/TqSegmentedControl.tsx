"use client";

import React from "react";

export interface TqSegmentOption<T extends string = string> {
  value: T;
  label: string;
  badge?: string | number;
  disabled?: boolean;
  icon?: React.ReactNode;
}

export interface TqSegmentedControlProps<T extends string = string> {
  value: T;
  options: readonly TqSegmentOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  disabled?: boolean;
  size?: "small" | "medium";
  className?: string;
  testId?: string;
}

export function TqSegmentedControl<T extends string = string>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  size = "medium",
  className,
  testId
}: TqSegmentedControlProps<T>) {
  return (
    <div
      className={`tq-segmented${size === "small" ? " tq-segmented-sm" : ""}${
        className ? ` ${className}` : ""
      }`}
      role="radiogroup"
      aria-label={ariaLabel}
      data-testid={testId}
      onKeyDown={(event) => {
        const keys = ["ArrowRight", "ArrowDown", "ArrowUp", "ArrowLeft", "Home", "End"];
        if (!keys.includes(event.key)) return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
        if (!buttons.length) return;
        event.preventDefault();
        const step = keys.indexOf(event.key) < 2 ? 1 : -1;
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
          : (index + step + buttons.length) % buttons.length;
        buttons[next].focus();
        buttons[next].click();
      }}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled || opt.disabled}
            className={`tq-segmented-btn${selected ? " is-active" : ""}`}
            onClick={() => {
              if (!disabled && !opt.disabled) onChange(opt.value);
            }}
          >
            {opt.icon ? <span className="tq-select-icon">{opt.icon}</span> : null}
            <span>{opt.label}</span>
            {opt.badge !== undefined ? (
              <span className="tq-segmented-badge tq-tabular">{opt.badge}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
