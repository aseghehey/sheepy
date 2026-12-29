import type { ReactNode } from "react";
import { Badge } from "./badges/Badge";
import { NARROW_KEEPS, rowBadges, type RowView } from "../lib/rowBadges";
import * as Icons from "./icons";

function iconOf(name: string) {
  const Icon = (Icons as Record<string, unknown>)[name];
  return typeof Icon === "function" ? (Icon as (p: { size?: number }) => ReactNode)({ size: 12 }) : undefined;
}

/**
 * A row's badges (lib/rowBadges.ts), right after its title: each the shared
 * Badge, icon-only and one size, what it says on hover and to assistive
 * tech. Those below NARROW_KEEPS hide in a narrow sidebar (styles.css).
 * Nothing is drawn for a row without any.
 */
export function RowBadges({ row }: { row: RowView }) {
  const specs = rowBadges(row).filter((s) => iconOf(s.icon) !== undefined);
  if (!specs.length) return null;
  // TODO(badges-fit): Badge's size="sm"; until it's here, .row-badges sizes them (styles.css).
  return (
    <span className="row-badges">
      {specs.map((s) => (
        <span key={s.id} className={`row-badge${s.priority < NARROW_KEEPS ? " gives-way" : ""}`} data-row-badge={s.id}>
          <Badge tone={s.tone} icon={iconOf(s.icon)} label={s.label} title={s.title} compact />
        </span>
      ))}
    </span>
  );
}
