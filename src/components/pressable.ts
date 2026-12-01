import type { KeyboardEvent, MouseEvent } from "react";

/**
 * A control that can't be a <button> (it sits inside one, a sidebar row or
 * a search result) but works like one: focusable, and Enter or Space runs it
 * as a click does, without also running the row's own action.
 */
export function pressable(run: () => void) {
  return {
    role: "button" as const,
    tabIndex: 0,
    onClick: (e: MouseEvent) => { e.stopPropagation(); run(); },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
      run();
    },
  };
}
