"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { useIsPhone } from "@/lib/use-is-phone";

export interface Column<T> {
  key: string;
  header: React.ReactNode;
  /** Public sort key accepted by the API (`sort=` / `sort=-`). */
  sortKey?: string;
  className?: string;
  render: (row: T) => React.ReactNode;
}

export interface DataTableProps<T extends { id: string }> {
  rows: T[];
  columns: Column<T>[];
  sort?: string;
  onSort?: (sort: string) => void;
  /** Link target for the whole row (rendered on the first column). */
  rowHref?: (row: T) => string;
  selectable?: boolean;
  selected?: Set<string>;
  onToggle?: (id: string) => void;
  onToggleAll?: (ids: string[]) => void;
  isPending?: boolean;
  /** Rows shown are from the previous query while a changed one loads. */
  isRefreshing?: boolean;
  isError?: boolean;
  error?: unknown;
  onRetry?: () => void;
  empty?: React.ReactNode;
  hasMore?: boolean;
  onLoadMore?: () => void;
  isLoadingMore?: boolean;
  caption?: string;
}

function SortIcon({ active, desc }: { active: boolean; desc: boolean }) {
  if (!active) return <ArrowUpDown className="size-3.5 opacity-50" aria-hidden />;
  return desc ? <ArrowDown className="size-3.5" aria-hidden /> : <ArrowUp className="size-3.5" aria-hidden />;
}

/** Generic sortable, selectable, cursor-paginated table for CRM lists. */
export function DataTable<T extends { id: string }>({
  rows,
  columns,
  sort,
  onSort,
  rowHref,
  selectable,
  selected,
  onToggle,
  onToggleAll,
  isPending,
  isRefreshing,
  isError,
  error,
  onRetry,
  empty,
  hasMore,
  onLoadMore,
  isLoadingMore,
  caption,
}: DataTableProps<T>) {
  const desc = Boolean(sort?.startsWith("-"));
  const sortKey = sort?.replace(/^-/, "");
  const allSelected = selectable && rows.length > 0 && rows.every((r) => selected?.has(r.id));
  const isPhone = useIsPhone();

  if (isPending) return <SkeletonRows rows={6} />;
  if (isError) {
    const message = error instanceof Error ? error.message : "Something went wrong.";
    return (
      <EmptyState
        title="Could not load records"
        description={message}
        action={onRetry ? <Button variant="secondary" onClick={onRetry}>Retry</Button> : undefined}
      />
    );
  }
  if (rows.length === 0) return <>{empty ?? <EmptyState title="Nothing here yet" />}</>;

  const loadMore = hasMore ? (
    <div className="mt-3 flex justify-center">
      <Button variant="secondary" onClick={onLoadMore} loading={isLoadingMore}>
        Load more
      </Button>
    </div>
  ) : null;

  if (isPhone) {
    return (
      <div className={cn("transition-opacity", isRefreshing && "opacity-70")} aria-busy={isRefreshing || undefined}>
        <CardList
          rows={rows}
          columns={columns}
          rowHref={rowHref}
          selectable={selectable}
          selected={selected}
          onToggle={onToggle}
          onToggleAll={onToggleAll}
          allSelected={Boolean(allSelected)}
          caption={caption}
        />
        {loadMore}
      </div>
    );
  }

  return (
    <div className={cn("transition-opacity", isRefreshing && "opacity-70")} aria-busy={isRefreshing || undefined}>
      <Table>
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <TableHeader>
          <TableRow>
            {selectable ? (
              <TableHead className="w-10">
                <input
                  type="checkbox"
                  aria-label="Select all rows"
                  className="size-4 accent-[var(--kl-primary)]"
                  checked={Boolean(allSelected)}
                  onChange={() => onToggleAll?.(rows.map((r) => r.id))}
                />
              </TableHead>
            ) : null}
            {columns.map((col) => {
              const active = Boolean(col.sortKey) && col.sortKey === sortKey;
              return (
                <TableHead key={col.key} className={col.className} aria-sort={active ? (desc ? "descending" : "ascending") : undefined}>
                  {col.sortKey && onSort ? (
                    <button
                      type="button"
                      className={cn("inline-flex items-center gap-1 hover:text-fg", active && "text-fg")}
                      onClick={() => onSort(active && !desc ? `-${col.sortKey}` : col.sortKey!)}
                    >
                      {col.header}
                      <SortIcon active={active} desc={desc} />
                    </button>
                  ) : (
                    col.header
                  )}
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id} className={cn(selected?.has(row.id) && "bg-primary-soft/40")}>
              {selectable ? (
                <TableCell>
                  <input
                    type="checkbox"
                    aria-label="Select row"
                    className="size-4 accent-[var(--kl-primary)]"
                    checked={Boolean(selected?.has(row.id))}
                    onChange={() => onToggle?.(row.id)}
                  />
                </TableCell>
              ) : null}
              {columns.map((col, index) => (
                <TableCell key={col.key} className={col.className}>
                  {index === 0 && rowHref ? (
                    // No viewport prefetch per row: every route is dynamic, so each visible row cost a
                    // server request on list load (19-28 per page) that the page itself never needed.
                    <Link prefetch={false} href={rowHref(row)} className="font-medium text-fg hover:text-primary hover:underline">
                      {col.render(row)}
                    </Link>
                  ) : (
                    col.render(row)
                  )}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {loadMore}
    </div>
  );
}

/** Columns a list marks as wide-screen only (hidden below lg/xl) stay off the phone cards too. */
const WIDE_ONLY = /(^|\s)hidden(\s|$)/;
const WIDE_BREAKPOINT = /(^|\s)(lg|xl|2xl):table-cell/;

/**
 * Phone layout of DataTable: one card per row instead of a squeezed table. The first column is the
 * card title (and the row link, stretched over the whole card), the `actions` column sits top right,
 * and the other columns become label/value pairs. Same rows, links, selection and actions.
 */
function CardList<T extends { id: string }>({
  rows,
  columns,
  rowHref,
  selectable,
  selected,
  onToggle,
  onToggleAll,
  allSelected,
  caption,
}: Pick<DataTableProps<T>, "rows" | "columns" | "rowHref" | "selectable" | "selected" | "onToggle" | "onToggleAll" | "caption"> & {
  allSelected: boolean;
}) {
  const [titleCol, ...rest] = columns;
  const actionsCol = rest.find((c) => c.key === "actions");
  const fields = rest.filter((c) => c !== actionsCol && !(WIDE_ONLY.test(c.className ?? "") && WIDE_BREAKPOINT.test(c.className ?? "")));
  return (
    <div className="flex flex-col gap-2">
      {selectable ? (
        <label className="flex min-h-11 items-center gap-3 self-start px-1 text-sm text-fg-muted">
          <input
            type="checkbox"
            className="size-5 accent-[var(--kl-primary)]"
            checked={allSelected}
            onChange={() => onToggleAll?.(rows.map((r) => r.id))}
          />
          Select all
        </label>
      ) : null}
      <ul aria-label={caption} className="flex flex-col gap-2">
        {rows.map((row) => (
          <li
            key={row.id}
            className={cn(
              "relative flex gap-2 rounded-md border border-border bg-surface p-3 shadow-sm",
              selected?.has(row.id) && "border-primary bg-primary-soft/40",
            )}
          >
            {selectable ? (
              <label className="relative z-10 -my-1 -ml-1 flex size-11 shrink-0 items-center justify-center">
                <input
                  type="checkbox"
                  aria-label="Select row"
                  className="size-5 accent-[var(--kl-primary)]"
                  checked={Boolean(selected?.has(row.id))}
                  onChange={() => onToggle?.(row.id)}
                />
              </label>
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="flex min-h-9 items-start gap-2">
                <div className="min-w-0 flex-1 py-1.5 font-medium text-fg">
                  {titleCol && rowHref ? (
                    <Link prefetch={false} href={rowHref(row)} className="after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-ring">
                      {titleCol.render(row)}
                    </Link>
                  ) : (
                    titleCol?.render(row)
                  )}
                </div>
                {actionsCol ? <div className="relative z-10 -mr-1 shrink-0">{actionsCol.render(row)}</div> : null}
              </div>
              {fields.length ? (
                <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-sm [&_a]:relative [&_a]:z-10 [&_button]:relative [&_button]:z-10">
                  {fields.map((col) => (
                    <React.Fragment key={col.key}>
                      <dt className="text-xs text-fg-muted">{col.header}</dt>
                      <dd className="min-w-0 break-words text-fg">{col.render(row)}</dd>
                    </React.Fragment>
                  ))}
                </dl>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Selection state helper for bulk actions. */
export function useSelection() {
  const [selected, setSelected] = React.useState<Set<string>>(() => new Set());
  const toggle = React.useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const toggleAll = React.useCallback((ids: string[]) => {
    setSelected((prev) => {
      const all = ids.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of ids) {
        if (all) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, []);
  const clear = React.useCallback(() => setSelected(new Set()), []);
  return { selected, toggle, toggleAll, clear };
}
