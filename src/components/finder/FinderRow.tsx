import { useEffect, useRef, type ReactNode } from "react";
import { highlightRanges } from "./match";
import { cn } from "@/lib/utils";

/** Matched letters of `text` marked with a token-backed highlight. */
export function Highlight({ text, query }: { text: string; query: string }) {
  const ranges = highlightRanges(text, query);
  if (ranges.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let cursor = 0;
  ranges.forEach((range, i) => {
    if (range.start > cursor) parts.push(text.slice(cursor, range.start));
    parts.push(
      <mark
        key={i}
        data-oc-finder-mark
        className="rounded-xs bg-[color-mix(in_oklch,var(--surface-brand-base)_24%,transparent)] px-0.5 font-medium text-[var(--text-strong)]"
      >
        {text.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  });
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}

/**
 * One two-line finder row: name in strong colour, path/details below in weak
 * small text. Rendered as a div with role="option" so rows can carry small
 * action buttons (nested buttons would be invalid inside a <button>).
 */
export interface FinderRowProps {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  trailing?: ReactNode;
  /** Extra small buttons at the right (e.g. "browse here", "…"). */
  actions?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  indent?: boolean;
  titleAttr?: string;
  onHover?: () => void;
  onSelect?: () => void;
  rowRef?: React.Ref<HTMLDivElement>;
  dataOc?: string;
  className?: string;
  /** Vertical alignment; center is for single-line rows (e.g. Browse view). */
  align?: "start" | "center";
  /** Extra detail lines inside the row body. */
  children?: ReactNode;
}

export function FinderRow({
  title,
  subtitle,
  icon,
  trailing,
  actions,
  selected = false,
  disabled = false,
  indent = false,
  titleAttr,
  onHover,
  onSelect,
  rowRef,
  dataOc,
  className,
  align = "start",
  children,
}: FinderRowProps) {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = (rowRef as React.RefObject<HTMLDivElement> | undefined) ?? ownRef;
  useEffect(() => {
    if (selected) (ref as React.RefObject<HTMLDivElement | null>).current?.scrollIntoView({ block: "nearest" });
  }, [selected, ref]);

  return (
    <div
      ref={ref}
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      title={titleAttr}
      data-oc-finder-row={dataOc ?? ""}
      {...(dataOc ? { [`data-oc-${dataOc}`]: "" } : {})}
      data-selected={selected ? "true" : undefined}
      aria-disabled={disabled || undefined}
      onMouseMove={disabled ? undefined : onHover}
      onClick={disabled ? undefined : onSelect}
      className={cn(
        "group flex min-h-11 min-w-0 cursor-pointer gap-2.5 rounded-md px-2.5 py-1.5 text-left transition-colors sm:min-h-0",
        align === "center" ? "items-center" : "items-start",
        indent && "pl-7",
        selected
          ? "bg-[var(--surface-raised-base-active)]"
          : "hover:bg-[var(--surface-base-hover)]",
        disabled && "pointer-events-none opacity-45",
        className,
      )}
    >
      {icon ? (
        <span
          className={`${align === "center" ? "" : "mt-0.5"} flex size-4 shrink-0 items-center justify-center text-[var(--text-weaker)]`}
        >
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] leading-5 text-[var(--text-strong)]">{title}</span>
        {subtitle ? (
          <span className="mt-0.5 block truncate text-[11px] leading-4 text-[var(--text-weaker)]">{subtitle}</span>
        ) : null}
        {children}
      </span>
      {trailing ? (
        <span
          className={`${align === "center" ? "" : "mt-0.5"} flex max-w-[45%] shrink-0 items-center gap-2 text-[11px] text-[var(--text-weaker)]`}
        >
          {trailing}
        </span>
      ) : null}
      {actions ? (
        <span
          className={`${align === "center" ? "" : "mt-0.5"} flex shrink-0 items-center gap-0.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-data-[selected=true]:opacity-100 sm:focus-within:opacity-100`}
          onClick={(e) => e.stopPropagation()}
        >
          {actions}
        </span>
      ) : null}
    </div>
  );
}

/** Small plain section heading (normal case, no counters). */
export function FinderSection({
  label,
  trailing,
  children,
}: {
  label: string;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mt-1.5 first:mt-0.5">
      <div className="flex items-center justify-between gap-2 px-2.5 pt-1.5 pb-1">
        <h3 className="text-[11px] font-medium text-[var(--text-weaker)]">{label}</h3>
        {trailing ? <span className="text-[10px] text-[var(--text-weaker)]">{trailing}</span> : null}
      </div>
      {children}
    </section>
  );
}

/** Quiet skeleton rows while a list loads (no spinner flash). */
export function FinderSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div data-oc-finder-skeleton className="px-2 py-1.5">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-2.5 px-1.5 py-2" aria-hidden>
          <span className="size-4 shrink-0 animate-pulse rounded bg-[var(--surface-base-hover)]" />
          <span className="min-w-0 flex-1">
            <span
              className="block h-3 animate-pulse rounded bg-[var(--surface-base-hover)]"
              style={{ width: `${45 + ((i * 17) % 35)}%` }}
            />
            <span
              className="mt-1.5 block h-2.5 animate-pulse rounded bg-[var(--surface-base-hover)]"
              style={{ width: `${60 + ((i * 11) % 30)}%` }}
            />
          </span>
        </div>
      ))}
    </div>
  );
}

/** Plain message inside the list (empty / error / offline states). */
export function FinderMessage({ children }: { children: ReactNode }) {
  return (
    <p
      data-oc-finder-message
      className="px-3 py-6 text-center text-xs leading-5 text-[var(--text-weaker)]"
    >
      {children}
    </p>
  );
}

/** Small icon button used by row actions and the breadcrumb/up controls. */
export function FinderIconButton({
  label,
  title,
  onClick,
  disabled,
  children,
  dataOc,
}: {
  label: string;
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
  dataOc?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      {...(dataOc ? { [`data-oc-${dataOc}`]: "" } : {})}
      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[var(--text-weaker)] transition-colors hover:bg-[var(--surface-base-hover)] hover:text-[var(--text-strong)] disabled:pointer-events-none disabled:opacity-40 max-sm:size-10"
    >
      {children}
    </button>
  );
}
