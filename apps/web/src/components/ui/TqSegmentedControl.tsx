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
