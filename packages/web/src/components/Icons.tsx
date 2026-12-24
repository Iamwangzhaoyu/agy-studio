import type { JSX } from 'preact';

interface IconProps {
  size?: number;
  color?: string;
}

export function FolderIcon({ open, size = 14 }: { open?: boolean; size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
      {open ? (
        <path
          d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1l1.4 1.5H13A1.5 1.5 0 0 1 14.5 5v1H3.2L1.5 12V3.5Zm1.7 3.5h11.3l-1.3 5.5A1.5 1.5 0 0 1 11.75 13.5H2.8a1.2 1.2 0 0 1-1.16-1.5L3.2 7Z"
          fill="#E8B954"
        />
      ) : (
        <path
          d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1l1.4 1.5H13A1.5 1.5 0 0 1 14.5 5v7A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12V3.5Z"
          fill="#D4A344"
        />
      )}
    </svg>
  );
}

export function FileIcon({ name, size = 14 }: { name: string; size?: number }): JSX.Element {
  const lower = name.toLowerCase();
  let color = '#8B949E';
  let label = '';

  if (lower.endsWith('.vue')) {
    color = '#42B883';
    label = 'V';
  } else if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) {
    color = '#61DAFB';
    label = 'R';
  } else if (lower.endsWith('.ts') || lower.endsWith('.mts')) {
    color = '#3178C6';
    label = 'T';
  } else if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    color = '#F7DF1E';
    label = 'J';
  } else if (lower.endsWith('.py')) {
    color = '#3776AB';
    label = 'P';
  } else if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.less')) {
    color = '#C678DD';
    label = '#';
  } else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    color = '#E34F26';
    label = '<';
  } else if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
    color = '#F59E0B';
    label = '{}';
  } else if (lower.endsWith('.md') || lower.endsWith('.mdx')) {
    color = '#60A5FA';
    label = 'M';
  } else if (lower.endsWith('.yml') || lower.endsWith('.yaml')) {
    color = '#F472B6';
    label = 'Y';
  } else if (lower.endsWith('.sql')) {
    color = '#2DD4BF';
    label = 'S';
  } else if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(lower)) {
    color = '#EC4899';
    label = 'I';
  }

  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
      <rect x="2" y="1.5" width="12" height="13" rx="2" fill={color} fill-opacity="0.18" stroke={color} stroke-width="1.2" />
      {label ? (
        <text
          x="8"
          y="11"
          text-anchor="middle"
          font-size={label.length > 1 ? '6.5' : '8'}
          font-weight="700"
          fill={color}
          font-family="monospace"
        >
          {label}
        </text>
      ) : (
        <path d="M5 6h6M5 9h4" stroke={color} stroke-width="1.2" stroke-linecap="round" />
      )}
    </svg>
  );
}

export function GitBranchIcon({ size = 14, color = 'currentColor' }: IconProps): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}>
      <circle cx="4.5" cy="3.5" r="1.75" stroke={color} stroke-width="1.4" />
      <circle cx="11.5" cy="5.5" r="1.75" stroke={color} stroke-width="1.4" />
      <circle cx="4.5" cy="12.5" r="1.75" stroke={color} stroke-width="1.4" />
      <path d="M4.5 5.25v5.5M11.5 7.25c0 2.5-7 1.5-7 3.5" stroke={color} stroke-width="1.4" stroke-linecap="round" />
    </svg>
  );
}

export function FilesNavIcon({ size = 16 }: IconProps): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none">
      <path d="M3 5a2 2 0 0 1 2-2h3.5l1.6 1.8H15a2 2 0 0 1 2 2v7.2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z" stroke="currentColor" stroke-width="1.6" />
    </svg>
  );
}

export function SearchNavIcon({ size = 16 }: IconProps): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none">
      <circle cx="9" cy="9" r="5.5" stroke="currentColor" stroke-width="1.6" />
      <path d="m13.2 13.2 3.8 3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
    </svg>
  );
}

export function RefreshIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <path d="M13.5 8A5.5 5.5 0 1 1 11.9 4.1M13.5 2.5v3h-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function SettingsIcon({ size = 14 }: IconProps): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <circle cx="8" cy="8" r="2.3" stroke="currentColor" stroke-width="1.4" />
      <path
        d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"
        stroke="currentColor"
        stroke-width="1.4"
        stroke-linecap="round"
      />
    </svg>
  );
}

export function ChevronIcon({ open, size = 12 }: { open: boolean; size?: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      fill="none"
      style={{
        flexShrink: 0,
        transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
        transition: 'transform 0.12s',
      }}
    >
      <path d="M4.2 2.5 7.8 6 4.2 9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}
