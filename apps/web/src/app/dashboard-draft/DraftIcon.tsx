import type { ReactNode } from "react";

export type IconName =
  | "grid"
  | "drive"
  | "folder"
  | "copy"
  | "broom"
  | "archive"
  | "activity"
  | "agents"
  | "settings"
  | "search"
  | "bell"
  | "chevron"
  | "arrow"
  | "refresh"
  | "check"
  | "warning"
  | "clock"
  | "x"
  | "menu"
  | "plus"
  | "filter"
  | "download"
  | "arrowUp"
  | "arrowDown"
  | "info"
  | "pause"
  | "play"
  | "external"
  | "cloud";

const glyphs: Record<IconName, ReactNode> = {
  grid: (
    <>
      <rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.4" />
      <rect x="14" y="3.5" width="6.5" height="6.5" rx="1.4" />
      <rect x="3.5" y="14" width="6.5" height="6.5" rx="1.4" />
      <rect x="14" y="14" width="6.5" height="6.5" rx="1.4" />
    </>
  ),
  drive: (
    <>
      <path d="M5.1 4.5h13.8l2.1 10v3.7a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 18.2v-3.7l2.1-10Z" />
      <path d="M3.3 14h17.4M6.5 17h.1M10 17h.1" />
    </>
  ),
  folder: (
    <path d="M3 7.3a1.8 1.8 0 0 1 1.8-1.8h4.4l2.1 2.3h7.9A1.8 1.8 0 0 1 21 9.6v8.1a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 17.7V7.3Z" />
  ),
  copy: (
    <>
      <rect x="8" y="8" width="12" height="12" rx="2" />
      <path d="M15.5 8V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h3" />
    </>
  ),
  broom: (
    <>
      <path d="m20 3-8.6 9M7.5 11l5.5 5.5M10.5 12.5l-6.8 3.3-.7 5.2 5.2-.7 3.3-6.8M3.5 17.2l3.3 3.3M16 20.5h5" />
    </>
  ),
  archive: (
    <>
      <rect x="3" y="4" width="18" height="4.5" rx="1.3" />
      <path d="M4.5 8.5V19a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5V8.5M9 12.5h6" />
    </>
  ),
  activity: <path d="M2.5 12H7l3-8 4 16 3-8h4.5" />,
  agents: (
    <>
      <rect x="3" y="4" width="18" height="12.5" rx="2" />
      <path d="M8.5 20h7M12 16.5V20M7 8h4M7 11.5h8" />
    </>
  ),
  settings: (
    <>
      <path d="m9.5 3-.6 2.3-1.6.9L5 5.6 2.5 9.9l1.7 1.7v1.8l-1.7 1.7L5 19.4l2.3-.6 1.6.9.6 2.3h5l.6-2.3 1.6-.9 2.3.6 2.5-4.3-1.7-1.7v-1.8l1.7-1.7L19 5.6l-2.3.6-1.6-.9L14.5 3h-5Z" />
      <circle cx="12" cy="12.5" r="3.1" />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.8" />
      <path d="m15.5 15.5 5 5" />
    </>
  ),
  bell: (
    <>
      <path d="M5.5 10a6.5 6.5 0 0 1 13 0c0 5 2 6.5 2 6.5h-17s2-1.5 2-6.5ZM9.5 20a2.7 2.7 0 0 0 5 0M12 2v1.5" />
    </>
  ),
  chevron: <path d="m9 5.5 6.5 6.5L9 18.5" />,
  arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
  refresh: (
    <>
      <path d="M20.5 10a8.5 8.5 0 0 0-14.7-4.5L3.5 8M3.5 3.5V8H8M3.5 14a8.5 8.5 0 0 0 14.7 4.5l2.3-2.5M16 16h4.5v4.5" />
    </>
  ),
  check: <path d="m4.5 12 5 5 10-10" />,
  warning: (
    <>
      <path d="m10.3 4.1-8 14a1.9 1.9 0 0 0 1.7 2.8h16a1.9 1.9 0 0 0 1.7-2.8l-8-14a2 2 0 0 0-3.4 0Z" />
      <path d="M12 8.5v5.5M12 17h.01" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7v5l3.5 2" />
    </>
  ),
  x: <path d="m6 6 12 12M6 18 18 6" />,
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  plus: <path d="M12 4v16M4 12h16" />,
  filter: (
    <>
      <path d="M3 5.5h18M6 12h12M9.5 18.5h5" />
      <circle cx="8" cy="5.5" r="1.5" fill="currentColor" stroke="none" />
      <circle cx="15.5" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </>
  ),
  download: (
    <>
      <path d="M12 3.5v11m-4-4 4 4 4-4M4 15.5v3A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5v-3" />
    </>
  ),
  arrowUp: <path d="M12 20V4m-6 6 6-6 6 6" />,
  arrowDown: <path d="M12 4v16m-6-6 6 6 6-6" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 10.5v6M12 7.5h.01" />
    </>
  ),
  pause: (
    <>
      <rect x="6" y="4.5" width="4" height="15" rx="1" />
      <rect x="14" y="4.5" width="4" height="15" rx="1" />
    </>
  ),
  play: <path d="m7 4.5 13 7.5-13 7.5v-15Z" />,
  external: (
    <>
      <path d="M14 3.5h6.5V10M20.5 3.5l-10 10M10 4.5H5A1.5 1.5 0 0 0 3.5 6v13A1.5 1.5 0 0 0 5 20.5h13a1.5 1.5 0 0 0 1.5-1.5v-5" />
    </>
  ),
  cloud: (
    <path d="M7 18.5h11a4.5 4.5 0 0 0 .6-9 6.7 6.7 0 0 0-12.8-1 5.1 5.1 0 0 0 1.2 10Z" />
  ),
};

export default function DraftIcon({
  name,
  size = 20,
  className,
}: {
  name: IconName;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {glyphs[name]}
    </svg>
  );
}

export function DriveOSMark({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      width="32"
      height="32"
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="m5 10 11-6 11 6-11 6L5 10Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="m5 16 11 6 11-6M5 22l11 6 11-6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="m11.5 10 4.5-2.5 4.5 2.5-4.5 2.5-4.5-2.5Z" fill="currentColor" />
    </svg>
  );
}
