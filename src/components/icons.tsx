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
export const CopyIcon = ({ size = 14 }: P) => svg(size, <><rect x="8" y="8" width="12" height="12" rx="2.5" /><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8" /></>, 1.8);
export const ReloadIcon = ({ size = 14 }: P) => svg(size, <><path d="M20 12a8 8 0 1 1-2.6-5.9L20 8.5" /><path d="M20 4v4.5h-4.5" /></>, 1.9);
export const FileIcon = ({ size = 14 }: P) => svg(size, <><path d="M14 3.5H7.5A2 2 0 0 0 5.5 5.5v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z" /><path d="M14 3.5V8h4.5M9 12.5h6M9 16h6" /></>, 1.7);
