"use client";

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Popover, PopoverSurface, PopoverTrigger } from "@fluentui/react-components";
import { Checkmark16Regular, ChevronDown16Regular, Search16Regular } from "@fluentui/react-icons";
import type { TqOption } from "./TqDropdown";

export interface TqComboboxProps<T extends string = string> {
  value: T;
  options: readonly TqOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  ariaLabel?: string;
  disabled?: boolean;
  size?: "small" | "medium";
  className?: string;
  style?: React.CSSProperties;
  testId?: string;
  prefix?: string;
  fullWidth?: boolean;
}

export function TqCombobox<T extends string = string>({
  value,
  options,
  onChange,
  placeholder = "请选择…",
  searchPlaceholder = "输入关键词筛选…",
  emptyText = "无匹配结果",
  ariaLabel,
  disabled = false,
  size = "medium",
  className,
  style,
  testId,
  prefix,
  fullWidth = false
}: TqComboboxProps<T>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);

  const selected = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        (opt.description && opt.description.toLowerCase().includes(q)) ||
        (opt.badge && opt.badge.toLowerCase().includes(q))
    );
  }, [options, query]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      const t = setTimeout(() => inputRef.current?.focus(), 20);
      return () => clearTimeout(t);
    }
  }, [open]);

  useEffect(() => {
    if (activeIndex >= filtered.length) {
      setActiveIndex(filtered.length > 0 ? 0 : -1);
    }
  }, [filtered.length, activeIndex]);

  function selectOption(opt: TqOption<T>) {
    if (opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      return;
    }
    if (["Home", "End", "ArrowDown", "ArrowUp"].includes(e.key)) {
      e.preventDefault();
      const direction = e.key === "End" || e.key === "ArrowUp" ? -1 : 1;
      const start = e.key === "Home" ? -1 : e.key === "End" ? 0 : activeIndex;
      for (let i = 1; i <= filtered.length; i++) {
        const next = (start + direction * i + filtered.length) % filtered.length;
        if (!filtered[next].disabled) {
          setActiveIndex(next);
          document.getElementById(listboxId + "-" + next)?.scrollIntoView({ block: "nearest" });
          break;
        }
      }
      return;
    }
    if (e.key === "Enter") {
      const target = filtered[activeIndex];
      if (target && !target.disabled) {
        e.preventDefault();
        selectOption(target);
      }
    }
  }

  return (
    <Popover
      open={open && !disabled}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning="below-start"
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
        >
          <span className="tq-select-trigger-label">
            {prefix ? <span className="tq-select-prefix">{prefix}</span> : null}
            <span className={selected ? "tq-truncate" : "tq-muted tq-truncate"}>
              {selected ? selected.label : placeholder}
            </span>
          </span>
          <ChevronDown16Regular
            aria-hidden="true"
            className={`tq-select-chevron${open ? " is-open" : ""}`}
          />
        </button>
      </PopoverTrigger>

      <PopoverSurface className="tq-dropdown-surface tq-combobox-surface" onKeyDown={handleKeyDown}>
        <div className="tq-combobox-search">
          <Search16Regular aria-hidden="true" className="tq-muted" />
          <input
            ref={inputRef}
            type="text"
            className="tq-combobox-input"
            value={query}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
        </div>
        <div role="listbox" id={listboxId} aria-label={ariaLabel} className="tq-dropdown-list">
          {filtered.length === 0 ? (
            <div className="tq-dropdown-empty">{emptyText}</div>
          ) : (
            filtered.map((opt, idx) => {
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
