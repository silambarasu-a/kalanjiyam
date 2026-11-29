"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Loader2, Search, Star } from "lucide-react";
import { cn } from "@/lib/utils";

export type NativeSelectOption = {
  value: string;
  label: string;
  /** Optional secondary text shown right-aligned and muted (e.g. balance, kind tag). */
  hint?: string;
  /**
   * Colour swatch rendered as a dot before the label — a Tailwind background
   * class. Used to colour-code the workspace member who owns the row.
   */
  dotClassName?: string;
  /** Small muted text right after the label (e.g. the owning member's name). */
  meta?: string;
  /** Renders a filled star after the label — used for favorite contacts. */
  favorite?: boolean;
  disabled?: boolean;
};

export type NativeSelectGroup = {
  label: string;
  options: NativeSelectOption[];
};

type Items = NativeSelectOption[] | NativeSelectGroup[];

function isGrouped(items: Items): items is NativeSelectGroup[] {
  return items.length > 0 && "options" in (items[0] as object);
}

/**
 * NativeSelect — fixed-list dropdown that mirrors the BankPicker shell so
 * Kind / account pickers visually line up with the Lender field.
 *
 * Supports flat options or grouped options (replaces native <optgroup>).
 */
export function NativeSelect({
  value,
  onChange,
  options,
  placeholder = "— pick —",
  className,
  disabled,
  autoFocus,
  searchable = false,
  searchPlaceholder = "Search…",
  loading = false,
  loadingMessage = "Loading…",
}: {
  value: string;
  onChange: (next: string) => void;
  options: Items;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Show a search box at the top of the dropdown and filter as the user types. */
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Show a spinner inside the trigger and disable interaction while data loads. */
  loading?: boolean;
  loadingMessage?: string;
}) {
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(-1);
  const [query, setQuery] = useState("");
  const [menuRect, setMenuRect] = useState<{ top: number; left: number; width: number } | null>(
    null,
  );
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Filtered, searchable view. Empty query → identity.
  const filteredOptions = useMemo<Items>(() => {
    if (!searchable || !query.trim()) return options;
    const q = query.trim().toLowerCase();
    const match = (o: NativeSelectOption) =>
      o.label.toLowerCase().includes(q) ||
      (o.hint?.toLowerCase().includes(q) ?? false) ||
      (o.meta?.toLowerCase().includes(q) ?? false);
    if (isGrouped(options)) {
      return options
        .map((g) => ({ ...g, options: g.options.filter(match) }))
        .filter((g) => g.options.length > 0);
    }
    return (options as NativeSelectOption[]).filter(match);
  }, [options, query, searchable]);

  // Flat list of selectable options for keyboard nav + lookup. The full
  // (unfiltered) list is used to render the trigger label even when the
  // current value is filtered out by the search query.
  const flatAll = useMemo<NativeSelectOption[]>(
    () =>
      isGrouped(options)
        ? options.flatMap((g) => g.options)
        : (options as NativeSelectOption[]),
    [options]
  );
  const flat = useMemo<NativeSelectOption[]>(
    () =>
      isGrouped(filteredOptions)
        ? filteredOptions.flatMap((g) => g.options)
        : (filteredOptions as NativeSelectOption[]),
    [filteredOptions]
  );

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
      setHighlighted(-1);
      setQuery("");
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  // Position the portaled menu under the trigger; recompute on scroll/resize
  // so it follows the trigger when an ancestor scrolls (e.g. table wrapper).
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      if (r) setMenuRect({ top: r.bottom, left: r.left, width: r.width });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  const selected = flatAll.find((o) => o.value === value);
  const display = selected?.label ?? "";

  // Auto-focus the search input when the menu opens (only side-effect
  // tied to `open`; query is cleared by `closeMenu` rather than a
  // setState-in-effect so the linter's react-hooks rule stays happy).
  useEffect(() => {
    if (!open || !searchable) return;
    const t = setTimeout(() => searchInputRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, [open, searchable]);

  function closeMenu() {
    setOpen(false);
    setHighlighted(-1);
    setQuery("");
  }

  function commit(next: string) {
    onChange(next);
    closeMenu();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setHighlighted((h) => Math.min(flat.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      setHighlighted((h) => Math.max(0, h - 1));
    } else if (e.key === "Enter" || e.key === " ") {
      if (open && highlighted >= 0 && flat[highlighted] && !flat[highlighted].disabled) {
        e.preventDefault();
        commit(flat[highlighted].value);
      } else if (!open) {
        e.preventDefault();
        setOpen(true);
        setHighlighted(Math.max(0, flat.findIndex((o) => o.value === value)));
      }
    } else if (e.key === "Escape") {
      closeMenu();
    }
  }

  function renderOption(o: NativeSelectOption, i: number) {
    return (
      <li key={o.value}>
        <button
          type="button"
          role="option"
          aria-selected={value === o.value}
          disabled={o.disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => !o.disabled && commit(o.value)}
          onMouseEnter={() => !o.disabled && setHighlighted(i)}
          className={cn(
            "flex w-full items-center gap-2 px-3 py-1.5 text-sm text-left",
            o.disabled && "opacity-50 cursor-not-allowed",
            !o.disabled && (highlighted === i ? "bg-accent text-accent-foreground" : "hover:bg-accent/50")
          )}
        >
          {o.dotClassName && (
            <span
              aria-hidden
              className={cn("h-2 w-2 shrink-0 rounded-full", o.dotClassName)}
            />
          )}
          {/* A long name truncates rather than pushing the hint (often a
              balance) out of the menu. */}
          <span className="min-w-0 flex-1 truncate" title={o.label}>
            {o.label}
            {o.favorite && (
              <Star
                aria-label="Favorite"
                className="ml-1.5 inline-block h-3 w-3 align-[-1px] fill-amber-400 text-amber-400"
              />
            )}
            {o.meta && <span className="ml-1.5 text-muted-foreground">· {o.meta}</span>}
          </span>
          {o.hint && (
            <span className="shrink-0 text-[10px] uppercase tracking-widest text-muted-foreground">
              {o.hint}
            </span>
          )}
          {value === o.value && <Check className="h-4 w-4 shrink-0 text-primary" />}
        </button>
      </li>
    );
  }

  return (
    <div ref={wrapRef} className={cn("relative", className)}>
      <div className="relative">
        <button
          ref={buttonRef}
          type="button"
          autoFocus={autoFocus}
          disabled={disabled || loading}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-busy={loading || undefined}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={onKeyDown}
          className="flex h-9 w-full items-center rounded-lg border border-input bg-transparent pl-3 pr-9 py-1 text-sm text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {!loading && selected?.dotClassName && (
            <span
              aria-hidden
              className={cn("mr-2 h-2 w-2 shrink-0 rounded-full", selected.dotClassName)}
            />
          )}
          <span
            className={cn(
              // min-w-0: a flex item won't shrink below its text otherwise,
              // and a long label would widen the trigger instead of truncating.
              "min-w-0 flex-1 truncate",
              (loading || !display) && "text-muted-foreground",
            )}
          >
            {loading ? loadingMessage : display || placeholder}
            {!loading && display && selected?.favorite && (
              <Star
                aria-label="Favorite"
                className="ml-1.5 inline-block h-3 w-3 align-[-1px] fill-amber-400 text-amber-400"
              />
            )}
            {!loading && display && selected?.meta && (
              <span className="ml-1.5 text-muted-foreground">· {selected.meta}</span>
            )}
          </span>
        </button>
        <span
          aria-hidden
          className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 inline-flex items-center justify-center rounded text-muted-foreground"
        >
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <ChevronDown className={cn("h-4 w-4 transition-transform", open && "rotate-180")} />
          )}
        </span>
      </div>

      {open && menuRect && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              role="listbox"
              style={{
                position: "fixed",
                top: menuRect.top + 4,
                left: menuRect.left,
                minWidth: menuRect.width,
                maxWidth: `min(28rem, calc(100vw - ${menuRect.left + 8}px))`,
              }}
              className="z-50 flex max-h-72 w-max flex-col overflow-hidden rounded-lg border bg-popover shadow-(--shadow-popover)"
            >
              {searchable && (
                <div className="flex items-center gap-2 border-b px-2 py-1.5">
                  <Search aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setHighlighted(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setHighlighted((h) => Math.min(flat.length - 1, h + 1));
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setHighlighted((h) => Math.max(0, h - 1));
                      } else if (e.key === "Enter") {
                        if (highlighted >= 0 && flat[highlighted] && !flat[highlighted].disabled) {
                          e.preventDefault();
                          commit(flat[highlighted].value);
                        }
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        closeMenu();
                      }
                    }}
                    placeholder={searchPlaceholder}
                    className="h-7 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
                  />
                </div>
              )}
              <div className="flex-1 overflow-y-auto">
              {flat.length === 0 ? (
                <div className="px-3 py-3 text-xs text-muted-foreground">
                  {searchable && query ? "No matches." : "No options."}
                </div>
              ) : isGrouped(filteredOptions) ? (
                <div className="py-1">
                  {filteredOptions.map((g) => (
                    <div key={g.label}>
                      <div className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-widest text-muted-foreground">
                        {g.label}
                      </div>
                      <ul>
                        {g.options.map((o) => {
                          const flatIdx = flat.indexOf(o);
                          return renderOption(o, flatIdx);
                        })}
                      </ul>
                    </div>
                  ))}
                </div>
              ) : (
                <ul className="py-1">
                  {(filteredOptions as NativeSelectOption[]).map((o, i) =>
                    renderOption(o, i),
                  )}
                </ul>
              )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
