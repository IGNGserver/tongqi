"use client";

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Popover, PopoverSurface, PopoverTrigger } from "@fluentui/react-components";
import { Checkmark16Regular, ChevronDown16Regular } from "@fluentui/react-icons";

export interface TqOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  badge?: string;
  disabled?: boolean;
  icon?: React.ReactNode;
}

export interface TqDropdownProps<T extends string = string> {
  value: T;
  options: readonly TqOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  size?: "small" | "medium";
  className?: string;
  style?: React.CSSProperties;
  testId?: string;
  prefix?: string;
  fullWidth?: boolean;
  positioning?: "below-start" | "below-end" | "above-start" | "above-end";
}

export function TqDropdown<T extends string = string>({
  value,
  options,
  onChange,
  placeholder = "请选择…",
  ariaLabel,
  disabled = false,
  size = "medium",
  className,
  style,
  testId,
  prefix,
  fullWidth = false,
  positioning = "below-start"
}: TqDropdownProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const listboxId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);

  const selected = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value]
  );

  useEffect(() => {
    if (!open) return;
    const idx = options.findIndex((o) => o.value === value && !o.disabled);
    if (idx >= 0) {
      setActiveIndex(idx);
    } else {
      setActiveIndex(options.findIndex((o) => !o.disabled));
    }
  }, [open, options, value]);

  function selectOption(opt: TqOption<T>) {
    if (opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (disabled) return;
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      return;
    }

    if (["Home", "End", "ArrowDown", "ArrowUp"].includes(e.key)) {
      e.preventDefault();
      const direction = e.key === "End" || e.key === "ArrowUp" ? -1 : 1;
      const start = e.key === "Home" ? -1 : e.key === "End" ? 0 : activeIndex;
      for (let i = 1; i <= options.length; i++) {
        const next = (start + direction * i + options.length) % options.length;
        if (!options[next].disabled) {
          setActiveIndex(next);
          document.getElementById(listboxId + "-" + next)?.scrollIntoView({ block: "nearest" });
          break;
        }
      }
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const target = options[activeIndex];
      if (target && !target.disabled) {
        selectOption(target);
      }
    }
  }

  return (
    <Popover
      open={open && !disabled}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning={positioning}
      trapFocus={false}
    >
      <PopoverTrigger disableButtonEnhancement>
        <button
          type="button"
          className={`tq-select-trigger${size === "small" ? " tq-select-trigger-sm" : ""}${
            fullWidth ? " tq-select-trigger-full" : ""
          }${className ? ` ${className}` : ""}`}
          style={style}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          data-testid={testId}
          onKeyDown={handleKeyDown}
        >
          <span className="tq-select-trigger-label">
            {prefix ? <span className="tq-select-prefix">{prefix}</span> : null}
            {selected?.icon ? <span className="tq-select-icon">{selected.icon}</span> : null}
            <span className={selected ? "tq-truncate" : "tq-muted tq-truncate"}>
              {selected ? selected.label : placeholder}
            </span>
            {selected?.badge ? (
              <span className="tq-pill tq-pill-neutral" style={{ marginLeft: 4 }}>
                {selected.badge}
              </span>
            ) : null}
          </span>
          <ChevronDown16Regular
            aria-hidden="true"
            className={`tq-select-chevron${open ? " is-open" : ""}`}
          />
        </button>
      </PopoverTrigger>

      <PopoverSurface
        className="tq-dropdown-surface"
        role="listbox"
        id={listboxId}
        aria-label={ariaLabel}
        onKeyDown={handleKeyDown}
      >
        <div ref={listRef} className="tq-dropdown-list">
          {options.length === 0 ? (
            <div className="tq-dropdown-empty">暂无可选项</div>
          ) : (
            options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  id={listboxId + "-" + idx}
                  aria-selected={isSelected}
                  disabled={opt.disabled}
                  className={`tq-dropdown-option${isSelected ? " is-selected" : ""}${
                    isActive ? " is-active" : ""
                  }`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => selectOption(opt)}
                >
                  <div className="tq-dropdown-option-main">
                    {opt.icon ? <span className="tq-select-icon">{opt.icon}</span> : null}
                    <div className="tq-dropdown-option-text">
                      <div className="tq-dropdown-option-row">
                        <span className="tq-truncate">{opt.label}</span>
                        {opt.badge ? (
                          <span className="tq-pill tq-pill-neutral">{opt.badge}</span>
                        ) : null}
                      </div>
                      {opt.description ? (
                        <span className="tq-dropdown-option-desc">{opt.description}</span>
                      ) : null}
                    </div>
                  </div>
                  {isSelected ? (
                    <Checkmark16Regular className="tq-dropdown-check" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      </PopoverSurface>
    </Popover>
  );
}
