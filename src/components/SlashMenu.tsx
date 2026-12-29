import type { ReactNode } from "react";
import type { AgentId } from "../lib/agents.js";
import { groupLabel, type SlashCommand } from "../lib/slash.js";
import { BadgePopover } from "./badges/BadgePopover";
import { Menu, MenuItem, MenuSection } from "./Menu";
import type { useMenuNav } from "./useMenuNav";

const groupOf = (c: SlashCommand) => c.group ?? "more";

// The slash commands that match what's typed: a Menu floating above the
// message box (`anchor`) in a BadgePopover, so it never moves the box. The
// box keeps the focus, and its keys move the menu (`nav`, the Composer's
// useMenuNav). A row is the command, what it does, and what it takes.
// `grouped`: under their groups' titles (the whole list, before a name is
// typed); else best match first.
export function SlashMenu({ agent, anchor, items, grouped, nav, onClose }: {
  agent: AgentId; anchor: HTMLElement; items: SlashCommand[]; grouped: boolean;
  nav: ReturnType<typeof useMenuNav>; onClose: () => void;
}) {
  const row = (c: SlashCommand, i: number) => (
    <MenuItem key={c.name} {...nav.itemProps(i)} detail={c.help} hint={c.args}>{`/${c.name}`}</MenuItem>
  );
  const rows: ReactNode = grouped ? sections(items).map(({ group, from, list }) => (
    <MenuSection key={group} title={groupLabel(group, agent)}>{list.map((c, n) => row(c, from + n))}</MenuSection>
  )) : items.map(row);
  return (
    <BadgePopover anchor={anchor} onClose={onClose} label="Slash commands" focus={false}>
      <Menu label="Slash commands" className="slash-menu" listProps={nav.listProps}>{rows}</Menu>
    </BadgePopover>
  );
}

/** `items` in runs of one group each, with where each run starts. */
function sections(items: SlashCommand[]) {
  const out: { group: string; from: number; list: SlashCommand[] }[] = [];
  items.forEach((c, i) => {
    const last = out[out.length - 1];
    if (last && last.group === groupOf(c)) last.list.push(c);
    else out.push({ group: groupOf(c), from: i, list: [c] });
  });
  return out;
}
