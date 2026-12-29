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
// The agents' logos, for the badge after each session's title that says
// which agent runs it (agents.json `badge.icon`, lib/rowBadges/agent.ts).
// Their path data is from Lobe Icons (github.com/lobehub/lobe-icons, npm
// @lobehub/icons-static-svg 1.107.0, MIT: see THIRD_PARTY_NOTICES); the
// logos are their owners' trademarks (docs/agents.md). Each is drawn twice,
// in its own colours and in one, the agent's tone (currentColor): which
// shows in a theme is agents.json's `badge.logo.colourOn` (lib/agentTones.js),
// the colours only where they read 3:1 on the badge's tint.
const logo = (agent: string, size: number, colour: React.ReactNode, mono: React.ReactNode) => (
  <span className="agent-logo" data-logo={agent}>
    <svg className="logo-colour" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">{colour}</svg>
    <svg className="logo-mono" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">{mono}</svg>
  </span>
);
/** What a logo's colours need once in the window: Codex's gradient (App.tsx). */
export const LogoDefs = () => (
  <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="sheepy-codex-logo" gradientUnits="userSpaceOnUse" x1="12" x2="12" y1="3" y2="21">
        <stop stopColor="#B1A7FF" /><stop offset=".5" stopColor="#7A9DFF" /><stop offset="1" stopColor="#3941FF" />
      </linearGradient>
    </defs>
  </svg>
);
// Claude Code: its own mark, the pixel figure its terminal greets you with.
const CLAUDE_CODE = "M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z";
export const ClaudeCodeIcon = ({ size = 14 }: P) => logo("claude", size,
  <path d={CLAUDE_CODE} fill="#D97757" fillRule="evenodd" clipRule="evenodd" />, <path d={CLAUDE_CODE} clipRule="evenodd" />);
// Codex: its prompt in a cloud, on a white tile.
export const CodexIcon = ({ size = 14 }: P) => logo("codex", size,
  <><path d="M19.503 0H4.496A4.496 4.496 0 000 4.496v15.007A4.496 4.496 0 004.496 24h15.007A4.496 4.496 0 0024 19.503V4.496A4.496 4.496 0 0019.503 0z" fill="#fff" /><path d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z" fill="url(#sheepy-codex-logo)" /></>,
  <path d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z" clipRule="evenodd" />);
// Kiro: its ghost, white on a purple tile.
export const KiroIcon = ({ size = 14 }: P) => logo("kiro", size,
  <><path d="M18.8 0H5.2A5.2 5.2 0 000 5.2v13.6A5.2 5.2 0 005.2 24h13.6a5.2 5.2 0 005.2-5.2V5.2A5.2 5.2 0 0018.8 0z" fill="#9046FF" /><path d="M7.97 16.376c-1.644 3.642 1.86 4.556 4.443 2.424.76 2.39 3.608.607 4.631-1.247 2.251-4.084 1.342-8.249 1.108-9.108-1.6-5.859-9.6-5.869-10.976.03-.323 1.033-.328 2.206-.507 3.423-.09.617-.16 1.009-.393 1.655-.139.373-.323.7-.62 1.257-.458.865-.264 2.53 2.101 1.665l.224-.1h-.01l-.001.001z" fill="#fff" /><path d="M12.722 10.985c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.218-.97a.61.61 0 01.537-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005zm2.703 0c-.656 0-.755-.785-.755-1.252 0-.423.074-.756.219-.97a.61.61 0 01.536-.283c.229 0 .428.095.567.289.159.218.243.55.243.964 0 .785-.303 1.252-.805 1.252h-.005z" fill="#000" /></>,
  <path d="M4.594 6.677C6.67-2.226 18.746-2.211 21.16 6.632c.353 1.297 1.725 7.582-1.673 13.747-1.545 2.797-5.841 5.49-6.99 1.883C8.6 25.477 3.315 24.1 5.789 18.609l-.318.143c-3.57 1.305-3.863-1.208-3.173-2.513.45-.84.727-1.335.937-1.897.353-.975.458-1.568.593-2.498.27-1.837.277-3.607.765-5.167zm8.37.01a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.214-.705 1.214-1.89 0-.622-.127-1.125-.367-1.455a1.014 1.014 0 00-.855-.435zm4.08 0a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.215-.705 1.215-1.89 0-.622-.128-1.125-.368-1.455a1.014 1.014 0 00-.855-.435z" />);
