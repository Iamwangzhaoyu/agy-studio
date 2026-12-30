import type { JSX } from 'preact';

interface IconProps {
  size?: number;
  color?: string;
}

const baseSvg = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  style: { flexShrink: 0, display: 'block' },
});

/** Muted vscode-icons style folder icon with subtle bottom-right semantic badge */
const FOLDER_BADGE: Record<string, string> = {
  src: '#4EA8DE', source: '#4EA8DE', packages: '#4EA8DE',
  components: '#41B883', views: '#41B883', pages: '#41B883', modules: '#34D399',
  styles: '#38BDF8', css: '#38BDF8',
  utils: '#F59E0B', lib: '#F59E0B',
  api: '#38BDF8', server: '#38BDF8', backend: '#38BDF8',
  router: '#FB923C', routes: '#FB923C',
  assets: '#EC6E9F', public: '#EC6E9F', images: '#EC6E9F', static: '#EC6E9F',
  data: '#2DD4BF', mock: '#2DD4BF',
  config: '#94A3B8', scripts: '#F59E0B', tools: '#F59E0B',
  types: '#3178C6',
  tests: '#A78BFA', test: '#A78BFA', __tests__: '#A78BFA',
  docs: '#60A5FA', doc: '#60A5FA',
  hooks: '#A78BFA', composables: '#41B883',
  store: '#FACC15', stores: '#FACC15',
  dist: '#64748B', build: '#64748B', node_modules: '#525866',
};

export function FolderIcon({
  open,
  name = '',
  size = 15,
}: {
  open?: boolean;
  name?: string;
  size?: number;
}): JSX.Element {
  const lower = name.toLowerCase();
  const badge = FOLDER_BADGE[lower];
  const fill = lower === 'node_modules' || lower === 'dist' || lower === 'build' ? '#636874' : '#8F96A3';
  const tab = lower === 'node_modules' || lower === 'dist' || lower === 'build' ? '#4B505A' : '#6E7582';

  return (
    <svg {...baseSvg(size)}>
      {open ? (
        <>
          <path d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.2l1.3 1.4H13A1.5 1.5 0 0 1 14.5 4.9V6H2.8L1.5 12V3.5Z" fill={tab} />
          <path d="M2.6 6.2h11.6a.8.8 0 0 1 .78.98l-1.2 5.2A1.5 1.5 0 0 1 12.3 13.5H2.4a1.1 1.1 0 0 1-1.08-1.34l1.28-5.96Z" fill={fill} />
        </>
      ) : (
        <>
          <path d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.2l1.3 1.4H13A1.5 1.5 0 0 1 14.5 4.9V6H1.5V3.5Z" fill={tab} />
          <rect x="1.5" y="4.8" width="13" height="8.7" rx="1.6" fill={fill} />
        </>
      )}
      {badge && (
        <rect x="8.6" y="8.4" width="6.2" height="5.4" rx="1.4" fill={badge} stroke="var(--bg-secondary, #131418)" stroke-width="0.9" />
      )}
    </svg>
  );
}

/** High-precision vscode-icons style file icons (authentic Vue, React, TS, JS, Python, etc.) */
export function FileIcon({ name, size = 15 }: { name: string; size?: number }): JSX.Element {
  const lower = name.toLowerCase();

  // package.json / lockfiles
  if (lower === 'package.json' || lower === 'package-lock.json') {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill="#CB3837" />
        <text x="8" y="11" text-anchor="middle" font-size="6.4" font-weight="800" fill="#FFFFFF" font-family="system-ui, sans-serif">npm</text>
      </svg>
    );
  }
  if (lower === 'pnpm-lock.yaml' || lower === 'pnpm-workspace.yaml') {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill="#F69220" />
        <rect x="3.5" y="3.5" width="2.6" height="2.6" fill="#fff" />
        <rect x="6.7" y="3.5" width="2.6" height="2.6" fill="#fff" />
        <rect x="9.9" y="3.5" width="2.6" height="2.6" fill="#fff" />
        <rect x="6.7" y="6.7" width="2.6" height="2.6" fill="#4E4E4E" />
        <rect x="9.9" y="6.7" width="2.6" height="2.6" fill="#4E4E4E" />
        <rect x="6.7" y="9.9" width="2.6" height="2.6" fill="#4E4E4E" />
      </svg>
    );
  }
  if (lower === '.nvmrc' || lower === '.npmrc') {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill={lower === '.nvmrc' ? '#68A063' : '#CB3837'} />
        <text x="8" y="10.8" text-anchor="middle" font-size="5.8" font-weight="800" fill="#FFF" font-family="system-ui, sans-serif">{lower === '.nvmrc' ? 'nv' : 'rc'}</text>
      </svg>
    );
  }
  if (/^nginx.*\.conf$/.test(lower)) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M8 1.5 13.8 4.8v6.4L8 14.5l-5.8-3.3V4.8L8 1.5Z" fill="#009639" />
        <text x="8" y="10.8" text-anchor="middle" font-size="7.2" font-weight="800" fill="#FFF" font-family="system-ui, sans-serif">N</text>
      </svg>
    );
  }

  // tsconfig / vite config
  if (lower.startsWith('tsconfig') && lower.endsWith('.json')) {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill="#3178C6" />
        <text x="8.1" y="11.2" text-anchor="middle" font-size="6.4" font-weight="800" fill="#FFFFFF" font-family="system-ui, sans-serif">TS</text>
      </svg>
    );
  }

  if (lower.startsWith('vite.config')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M2.2 3.2 8 13.8 13.8 3.2 8 4.8 2.2 3.2Z" fill="#646CFF" />
        <path d="M9.6 2.2 6.8 7.5h2.2l-1.5 4.2 4.3-5.6H9.4l.2-3.9Z" fill="#FFCA28" />
      </svg>
    );
  }

  if (lower === 'dockerfile' || lower.startsWith('docker-compose')) {
    return (
      <svg {...baseSvg(size)}>
        <rect x="2" y="7" width="12" height="5" rx="2" fill="#2496ED" />
        <rect x="4" y="4.5" width="2.2" height="2" fill="#2496ED" />
        <rect x="6.8" y="4.5" width="2.2" height="2" fill="#2496ED" />
        <rect x="9.6" y="4.5" width="2.2" height="2" fill="#2496ED" />
      </svg>
    );
  }

  // Official Vue dual-V logo
  if (lower.endsWith('.vue')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M1.4 2.5h2.7L8 9.2l3.9-6.7h2.7L8 13.8 1.4 2.5Z" fill="#41B883" />
        <path d="M4.1 2.5h2.3L8 5.3l1.6-2.8h2.3L8 9.2 4.1 2.5Z" fill="#35495E" />
      </svg>
    );
  }

  // Official React atom logo
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) {
    const stroke = lower.endsWith('.tsx') ? '#38BDF8' : '#61DAFB';
    return (
      <svg {...baseSvg(size)}>
        <circle cx="8" cy="8" r="1.4" fill={stroke} />
        <ellipse cx="8" cy="8" rx="6.2" ry="2.4" stroke={stroke} stroke-width="1.15" />
        <ellipse cx="8" cy="8" rx="6.2" ry="2.4" stroke={stroke} stroke-width="1.15" transform="rotate(60 8 8)" />
        <ellipse cx="8" cy="8" rx="6.2" ry="2.4" stroke={stroke} stroke-width="1.15" transform="rotate(120 8 8)" />
      </svg>
    );
  }

  // TypeScript declaration (.d.ts) teal badge
  if (lower.endsWith('.d.ts')) {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill="#14B8A6" />
        <text x="8.1" y="11.4" text-anchor="middle" font-size="6.4" font-weight="800" fill="#FFFFFF" font-family="system-ui, sans-serif">dT</text>
      </svg>
    );
  }

  // TypeScript badge
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts')) {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill="#3178C6" />
        <text x="8.3" y="11.6" text-anchor="middle" font-size="7.4" font-weight="800" fill="#FFFFFF" font-family="system-ui, sans-serif">TS</text>
      </svg>
    );
  }

  // JavaScript badge
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill="#F0DB4F" />
        <text x="8.6" y="11.8" text-anchor="middle" font-size="7.6" font-weight="800" fill="#1E1E1E" font-family="system-ui, sans-serif">JS</text>
      </svg>
    );
  }

  // Python dual-snake logo
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M7.9 1.6c-2.6 0-2.4 1.1-2.4 1.1v1.2h2.5v.4H4.5S2.2 4 2.2 6.6s1.8 2.5 1.8 2.5h1.1V7.9s-.1-1.8 1.8-1.8h2.6s1.5 0 1.5-1.5V3.1s.2-1.5-3.1-1.5Zm-1.3.9a.55.55 0 1 1 0 1.1.55.55 0 0 1 0-1.1Z" fill="#3776AB" />
        <path d="M8.1 14.4c2.6 0 2.4-1.1 2.4-1.1v-1.2H8v-.4h3.5s2.3.3 2.3-2.3-1.8-2.5-1.8-2.5h-1.1v1.2s.1 1.8-1.8 1.8H6.5s-1.5 0-1.5 1.5v1.5s-.2 1.5 3.1 1.5Zm1.3-.9a.55.55 0 1 1 0-1.1.55.55 0 0 1 0 1.1Z" fill="#FFD43B" />
      </svg>
    );
  }

  // HTML shield
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M2.2 1.6h11.6L12.7 12.6 8 14.4l-4.7-1.8L2.2 1.6Z" fill="#E44D26" />
        <text x="8" y="10.4" text-anchor="middle" font-size="6.4" font-weight="800" fill="#FFF" font-family="system-ui, sans-serif">5</text>
      </svg>
    );
  }

  // CSS shield / SCSS / LESS
  if (lower.endsWith('.css')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M2.2 1.6h11.6L12.7 12.6 8 14.4l-4.7-1.8L2.2 1.6Z" fill="#264DE4" />
        <text x="8" y="10.4" text-anchor="middle" font-size="6.4" font-weight="800" fill="#FFF" font-family="system-ui, sans-serif">3</text>
      </svg>
    );
  }
  if (lower.endsWith('.scss') || lower.endsWith('.sass') || lower.endsWith('.less')) {
    const color = lower.endsWith('.less') ? '#1D365D' : '#CD6799';
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="1.5" width="13" height="13" rx="2.4" fill={color} />
        <text x="8" y="10.9" text-anchor="middle" font-size="6" font-weight="800" fill="#FFF" font-family="system-ui, sans-serif">{lower.endsWith('.less') ? '{L}' : 'S'}</text>
      </svg>
    );
  }

  // JSON
  if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M5.5 2.5C4.2 2.5 4 3.4 4 4.5v1.7c0 .8-.5 1.4-1.3 1.8.8.4 1.3 1 1.3 1.8v1.7c0 1.1.2 2 1.5 2M10.5 2.5c1.3 0 1.5.9 1.5 2v1.7c0 .8.5 1.4 1.3 1.8-.8.4-1.3 1-1.3 1.8v1.7c0 1.1-.2 2-1.5 2" stroke="#F59E0B" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }

  // Markdown
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) {
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.5" y="3" width="13" height="10" rx="2" stroke="#60A5FA" stroke-width="1.3" />
        <path d="M3.8 10.5V5.8L6 8.3l2.2-2.5v4.7M11.2 5.8v4.5m0 0-1.4-1.4m1.4 1.4 1.4-1.4" stroke="#60A5FA" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }

  // YAML
  if (lower.endsWith('.yml') || lower.endsWith('.yaml')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M3 4.5h10M5.5 8h7.5M5.5 11.5h7.5" stroke="#F472B6" stroke-width="1.5" stroke-linecap="round" />
        <circle cx="3" cy="8" r="1" fill="#F472B6" />
        <circle cx="3" cy="11.5" r="1" fill="#F472B6" />
      </svg>
    );
  }

  // SQL
  if (lower.endsWith('.sql')) {
    return (
      <svg {...baseSvg(size)}>
        <ellipse cx="8" cy="4" rx="5" ry="2" stroke="#2DD4BF" stroke-width="1.3" />
        <path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2" stroke="#2DD4BF" stroke-width="1.3" />
      </svg>
    );
  }

  // Images & SVG
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(lower)) {
    return (
      <svg {...baseSvg(size)}>
        <rect x="2" y="2.5" width="12" height="11" rx="2" stroke="#EC4899" stroke-width="1.3" />
        <circle cx="5.5" cy="6" r="1.2" fill="#EC4899" />
        <path d="m2.5 11.5 3.3-3.2 2.4 2.3 2.1-2.2 3.2 3.1" stroke="#EC4899" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }

  // Shell / Env
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh') || lower.startsWith('.env')) {
    const color = lower.startsWith('.env') ? '#FACC15' : '#4ADE80';
    return (
      <svg {...baseSvg(size)}>
        <rect x="1.8" y="2.5" width="12.4" height="11" rx="2" stroke={color} stroke-width="1.3" />
        <path d="m4.5 6.2 2.3 1.8-2.3 1.8M8.2 9.8h3.2" stroke={color} stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }

  // Git config / gitignore
  if (lower.startsWith('.git')) {
    return (
      <svg {...baseSvg(size)}>
        <path d="M14.1 7.3 8.7 1.9a1 1 0 0 0-1.4 0L1.9 7.3a1 1 0 0 0 0 1.4l5.4 5.4a1 1 0 0 0 1.4 0l5.4-5.4a1 1 0 0 0 0-1.4Z" fill="#F14E32" fill-opacity="0.2" stroke="#F14E32" stroke-width="1.2" />
        <circle cx="8" cy="5.5" r="1" fill="#F14E32" />
        <circle cx="8" cy="10.5" r="1" fill="#F14E32" />
        <path d="M8 6.5v3" stroke="#F14E32" stroke-width="1.2" />
      </svg>
    );
  }

  // Default generic code/text file
  return (
    <svg {...baseSvg(size)}>
      <path d="M4 1.8h5.5L13 5.3V13a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 13V3A1.2 1.2 0 0 1 4 1.8Z" stroke="#94A3B8" stroke-width="1.25" fill="#94A3B8" fill-opacity="0.1" />
      <path d="M9.3 1.8V5.5H13M5.3 8.5h5.4M5.3 11h3.6" stroke="#94A3B8" stroke-width="1.2" stroke-linecap="round" />
    </svg>
  );
}

// =========================================================================
// Unified Lucide-style 1.5px stroke UI icons (zero ugly emojis!)
// =========================================================================

export function FilesNavIcon({ size = 14 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M2 4.2A1.5 1.5 0 0 1 3.5 2.7H6l1.3 1.4h5.2A1.5 1.5 0 0 1 14 5.6v6.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.8V4.2Z" stroke="currentColor" stroke-width="1.4" />
    </svg>
  );
}

export function SearchNavIcon({ size = 14 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <circle cx="7.2" cy="7.2" r="4.5" stroke="currentColor" stroke-width="1.45" />
      <path d="m10.7 10.7 3.1 3.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  );
}

export function GitBranchIcon({ size = 14, color = 'currentColor' }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <circle cx="4.5" cy="3.5" r="1.7" stroke={color} stroke-width="1.4" />
      <circle cx="11.5" cy="5.5" r="1.7" stroke={color} stroke-width="1.4" />
      <circle cx="4.5" cy="12.5" r="1.7" stroke={color} stroke-width="1.4" />
      <path d="M4.5 5.2v5.6M11.5 7.2c0 2.4-7 1.4-7 3.6" stroke={color} stroke-width="1.4" stroke-linecap="round" />
    </svg>
  );
}

export function FilePlusIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M4 1.8h5.2L12.8 5.4V13a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 13V3A1.2 1.2 0 0 1 4 1.8Z" stroke="currentColor" stroke-width="1.35" />
      <path d="M8 7v4.2M5.9 9.1h4.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
    </svg>
  );
}

export function FolderPlusIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M2 4.2A1.4 1.4 0 0 1 3.4 2.8H6l1.2 1.4h5.4A1.4 1.4 0 0 1 14 5.6v6.2a1.4 1.4 0 0 1-1.4 1.4H3.4A1.4 1.4 0 0 1 2 11.8V4.2Z" stroke="currentColor" stroke-width="1.35" />
      <path d="M8 6.8v3.8M6.1 8.7h3.8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
    </svg>
  );
}

export function RefreshIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M13.3 8A5.3 5.3 0 1 1 11.7 4.2M13.3 2.6v2.9h-2.9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function SettingsIcon({ size = 14 }: IconProps): JSX.Element {
  // Authentic Lucide cog/gear silhouette (clearly distinct from SunIcon!)
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ flexShrink: 0, display: 'block' }}>
      <path
        d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.9" />
    </svg>
  );
}

export function FormatIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M2.5 4h11M2.5 8h7.5M2.5 12h9.5M12 7.5l2 2-2 2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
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
        display: 'block',
        transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
        transition: 'transform 0.16s cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      <path d="M4.2 2.5 7.8 6 4.2 9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function EyeIcon({ off, size = 13 }: { off?: boolean; size?: number }): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M1.8 8S4.2 3.8 8 3.8 14.2 8 14.2 8 11.8 12.2 8 12.2 1.8 8 1.8 8Z" stroke="currentColor" stroke-width="1.35" />
      <circle cx="8" cy="8" r="1.8" stroke="currentColor" stroke-width="1.35" />
      {off && <path d="M2.5 13.5 13.5 2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />}
    </svg>
  );
}

export function SplitHIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.8" stroke="currentColor" stroke-width="1.35" />
      <path d="M8 2.5v11" stroke="currentColor" stroke-width="1.35" />
    </svg>
  );
}

export function SplitVIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.8" stroke="currentColor" stroke-width="1.35" />
      <path d="M2 8h12" stroke="currentColor" stroke-width="1.35" />
    </svg>
  );
}

export function SidebarToggleIcon({ size = 14 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.8" stroke="currentColor" stroke-width="1.35" />
      <path d="M5.8 2.5v11" stroke="currentColor" stroke-width="1.35" />
    </svg>
  );
}

export function SunIcon({ size = 14 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <circle cx="8" cy="8" r="2.7" stroke="currentColor" stroke-width="1.4" />
      <path d="M8 1.7v1.5M8 12.8v1.5M1.7 8h1.5M12.8 8h1.5M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
  );
}

export function MoonIcon({ size = 14 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M13.2 9.8A5.4 5.4 0 0 1 6.2 2.8a5.4 5.4 0 1 0 7 7Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
    </svg>
  );
}

export function SparklesIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M8 2 9.4 6.6 14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4L8 2Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
    </svg>
  );
}

export function PlusIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
    </svg>
  );
}

export function MinusIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M3.2 8h9.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
    </svg>
  );
}

export function UndoIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M3.5 6.5H10a3 3 0 1 1 0 6H7.2M3.5 6.5 6.2 3.8M3.5 6.5l2.7 2.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function BanIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.35" />
      <path d="m4.2 4.2 7.6 7.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
    </svg>
  );
}

export function TrashIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M3 4.5h10M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.3A1.2 1.2 0 0 0 6.3 14h3.4a1.2 1.2 0 0 0 1.2-1.2l.6-8.3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function PencilIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2L5.8 12.4l-3 .8.8-3 7.7-7.7Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
    </svg>
  );
}

export function CopyIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.4" stroke="currentColor" stroke-width="1.35" />
      <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" stroke="currentColor" stroke-width="1.35" />
    </svg>
  );
}

export function ExternalIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M11.5 9.5v2.8A1.2 1.2 0 0 1 10.3 13.5H3.7a1.2 1.2 0 0 1-1.2-1.2V5.7a1.2 1.2 0 0 1 1.2-1.2h2.8" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function CheckIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="m3 8.3 3.2 3.2L13 4.7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ArrowUpIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M8 12.8V3.2M4.3 6.8 8 3.2l3.7 3.6" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ArrowDownIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M8 3.2v9.6M4.3 9.2 8 12.8l3.7-3.6" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ListIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M5.5 4.2h8M5.5 8h8M5.5 11.8h8" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" />
      <circle cx="3" cy="4.2" r="0.9" fill="currentColor" />
      <circle cx="3" cy="8" r="0.9" fill="currentColor" />
      <circle cx="3" cy="11.8" r="0.9" fill="currentColor" />
    </svg>
  );
}

export function TreeViewIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M3 3h4M3 3v9.5h4.5M3 8h4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
      <rect x="8.2" y="6.6" width="5" height="2.8" rx="0.8" stroke="currentColor" stroke-width="1.25" />
      <rect x="8.2" y="11" width="5" height="2.8" rx="0.8" stroke="currentColor" stroke-width="1.25" />
    </svg>
  );
}

export function ClockIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.35" />
      <path d="M8 4.8V8l2.2 1.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function ReplaceIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M3 5.5h8.5L9.2 3.2M13 10.5H4.5l2.3 2.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function BookOpenIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M2 3.5h4.2A1.8 1.8 0 0 1 8 5.3v7.4A1.5 1.5 0 0 0 6.5 11.2H2V3.5ZM14 3.5H9.8A1.8 1.8 0 0 0 8 5.3v7.4a1.5 1.5 0 0 1 1.5-1.5H14V3.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
    </svg>
  );
}

export function XIcon({ size = 12 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  );
}

export function DiffIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.8" stroke="currentColor" stroke-width="1.3" />
      <path d="M8 2.5v11M4 6.5h2M5 5.5v2M10 9.5h2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    </svg>
  );
}

export function TerminalIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.8" stroke="currentColor" stroke-width="1.35" />
      <path d="m4.5 6.2 2.4 1.9-2.4 1.9M8.2 10h3.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function StopIcon({ size = 12 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.6" fill="currentColor" />
    </svg>
  );
}

export function CollapseFoldersIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="2.2" y="2.2" width="8.6" height="8.6" rx="1.5" stroke="currentColor" stroke-width="1.3" />
      <path d="M5 6.5h3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
      <path d="M5.5 13.4h6.4A1.6 1.6 0 0 0 13.5 11.8V5.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    </svg>
  );
}

export function AlertTriangleIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M8 2.2 14 13.2H2L8 2.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
      <path d="M8 6.2v3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      <circle cx="8" cy="11.3" r="0.8" fill="currentColor" />
    </svg>
  );
}

export function BookmarkIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M4.2 2.4h7.6a.8.8 0 0 1 .8.8v10.4L8 10.8l-4.6 2.8V3.2a.8.8 0 0 1 .8-.8Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
    </svg>
  );
}

export function LockIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <rect x="3.2" y="7.2" width="9.6" height="6.4" rx="1.5" stroke="currentColor" stroke-width="1.5" />
      <path d="M5.4 7.2V5.3a2.6 2.6 0 0 1 5.2 0v1.9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  );
}

export function PaperclipIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M10.8 5.2 6.1 9.9a1.8 1.8 0 0 0 2.5 2.5l5-5a3.2 3.2 0 1 0-4.5-4.5l-5.2 5.2a4.6 4.6 0 0 0 6.5 6.5l4.4-4.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function CodeIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M5.6 4.4 2.2 8l3.4 3.6M10.4 4.4 13.8 8l-3.4 3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function WrenchIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M10.6 2.4a3.2 3.2 0 0 0-3.8 4.4L2.6 11a1.5 1.5 0 0 0 2.1 2.1l4.2-4.2a3.2 3.2 0 0 0 4.4-3.8l-1.9 1.9-2.1-.6-.6-2.1 1.9-1.9Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
    </svg>
  );
}

export function ScaleIcon({ size = 13 }: IconProps): JSX.Element {
  return (
    <svg {...baseSvg(size)}>
      <path d="M8 2.4v11.2M4.8 13.6h6.4M3.2 5.2h9.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
      <path d="M3.2 5.2 1.8 9.2h2.8L3.2 5.2ZM12.8 5.2l-1.4 4h2.8l-1.4-4Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
    </svg>
  );
}
