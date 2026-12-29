// The window's icons, drawn alike: one size, one stroke, centred in their
// buttons, so a row of them lines up and spaces evenly.
type P = { size?: number };
const svg = (size: number, children: React.ReactNode, width = 1.9) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
export const PlusIcon = ({ size = 15 }: P) => svg(size, <path d="M12 5v14M5 12h14" />, 2.1);
export const CloseIcon = ({ size = 13 }: P) => svg(size, <path d="M6 6l12 12M18 6 6 18" />, 2.1);
export const SearchIcon = ({ size = 15 }: P) => svg(size, <><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4-4" /></>, 2.1);
export const SidebarIcon = ({ size = 15 }: P) => svg(size, <><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M9 4v16" /></>);
export const SlidersIcon = ({ size = 15 }: P) => svg(size, <><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></>);
export const MailOpenIcon = ({ size = 14 }: P) => svg(size, <><path d="M3 10.5 12 4l9 6.5V19a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19z" /><path d="m3 10.5 9 6 9-6" /></>, 1.8);
export const MailIcon = ({ size = 14 }: P) => svg(size, <><rect x="3" y="5.5" width="18" height="13" rx="1.5" /><path d="m3.5 6.5 8.5 6.5 8.5-6.5" /></>, 1.8);
export const ChevronIcon = ({ size = 10 }: P) => svg(size, <path d="m9 5 7 7-7 7" />, 2.6);
export const CopyIcon = ({ size = 14 }: P) => svg(size, <><rect x="8" y="8" width="12" height="12" rx="2.5" /><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8" /></>, 1.8);
export const ForkIcon = ({ size = 14 }: P) => svg(size, <><circle cx="6" cy="5" r="2" /><circle cx="18" cy="5" r="2" /><circle cx="12" cy="19" r="2" /><path d="M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7M12 12v5" /></>, 2.2);
export const ReloadIcon = ({ size = 14 }: P) => svg(size, <><path d="M20 12a8 8 0 1 1-2.6-5.9L20 8.5" /><path d="M20 4v4.5h-4.5" /></>, 1.9);
export const FileIcon = ({ size = 14 }: P) => svg(size, <><path d="M14 3.5H7.5A2 2 0 0 0 5.5 5.5v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z" /><path d="M14 3.5V8h4.5M9 12.5h6M9 16h6" /></>, 1.7);
export const CommentIcon = ({ size = 14 }: P) => svg(size, <path d="M5.5 18.5 4 21l3.4-1.3A8.5 8.5 0 1 0 3.5 12a8.4 8.4 0 0 0 2 5.5z" />, 1.8);
export const CheckIcon = ({ size = 14 }: P) => svg(size, <path d="m5 12.5 4.5 4.5L19 7.5" />, 2.1);
export const BellIcon = ({ size = 14 }: P) => svg(size, <><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z" /><path d="M10 20.5a2.2 2.2 0 0 0 4 0" /></>, 1.8);
export const BellOffIcon = ({ size = 14 }: P) => svg(size, <><path d="M8.2 6.3A6 6 0 0 1 18 11v4M6 11v5.5l-1.5 2H17" /><path d="M10 20.5a2.2 2.2 0 0 0 4 0M4 4l16 16" /></>, 1.8);
// A Claude Code agent a session runs as (`claude --agent`): a persona.
// A model (the composer's model badge): a chip.
export const ModelIcon = ({ size = 13 }: P) => svg(size, <><rect x="6.5" y="6.5" width="11" height="11" rx="2" /><path d="M9.5 3v3.5M14.5 3v3.5M9.5 17.5V21M14.5 17.5V21M3 9.5h3.5M3 14.5h3.5M17.5 9.5H21M17.5 14.5H21" /></>, 1.9);
export const AgentIcon = ({ size = 13 }: P) => svg(size, <><circle cx="12" cy="8.5" r="3.5" /><path d="M5 20a7 7 0 0 1 14 0" /><path d="M18.5 3.5v3M17 5h3" /></>, 2);
export const TerminalIcon = ({ size = 14 }: P) => svg(size, <><rect x="3" y="4.5" width="18" height="15" rx="2.5" /><path d="m7.5 9.5 3 2.5-3 2.5M13 15h3.5" /></>, 2);
// The agents' own icons, for the badge that says which runs a session and
// each session's row (agents.json `badge.icon`): Sheepy's own simple
// drawings that recall each program, not their official logos. Kiro: a
// ghost. Claude Code: a spark. Codex: a cloud with a prompt in it.
export const KiroIcon = ({ size = 14 }: P) => svg(size, <><path d="M6 20.5V10a6 6 0 0 1 12 0v10.5l-2-1.6-2 1.6-2-1.6-2 1.6-2-1.6z" /><circle cx="10" cy="10.5" r="1.1" fill="currentColor" stroke="none" /><circle cx="14" cy="10.5" r="1.1" fill="currentColor" stroke="none" /></>, 1.8);
export const ClaudeCodeIcon = ({ size = 14 }: P) => svg(size, <path d="M12 9.6V2.4M13.4 10.1l2.8-3.9M14.3 11.3l6.8-2.3M14.3 12.7l4.5 1.5M13.4 13.9l4.2 5.9M12 14.4v4.8M10.6 13.9l-4.2 5.9M9.7 12.7l-4.5 1.5M9.7 11.3 2.9 9M10.6 10.1 7.8 6.2" />, 2.2);
export const CodexIcon = ({ size = 14 }: P) => svg(size, <><path d="M7.5 19h9a4.2 4.2 0 0 0 .7-8.35A5.6 5.6 0 0 0 6.4 9.9 4.6 4.6 0 0 0 7.5 19z" /><path d="m9.3 12.6 2 1.7-2 1.7M12.8 16h2.4" /></>, 1.8);
