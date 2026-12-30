import { useMemo, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { copyToClipboard } from '../api';

interface Props {
  locale: Locale;
  content: string;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function formatJsonPath(pathParts: Array<string | number>): string {
  let out = '$';
  for (const part of pathParts) {
    if (typeof part === 'number') {
      out += `[${part}]`;
    } else if (/^[A-Za-z_$][\w$]*$/.test(part)) {
      out += `.${part}`;
    } else {
      out += `[${JSON.stringify(part)}]`;
    }
  }
  return out;
}

function matchesFilter(key: string | number | undefined, value: unknown, q: string, depth: number): boolean {
  if (!q) return true;
  if (key !== undefined && String(key).toLowerCase().includes(q)) return true;
  if (value === null || typeof value !== 'object') {
    return String(value).toLowerCase().includes(q);
  }
  if (depth > 8) return false;
  if (Array.isArray(value)) {
    return value.some((v, i) => matchesFilter(i, v, q, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (matchesFilter(k, v, q, depth + 1)) return true;
  }
  return false;
}

function JsonNode({
  nodeKey,
  value,
  pathParts,
  depth,
  filterQ,
  expandGen,
  expandAll,
  onCopyPath,
  onCopyVal,
}: {
  nodeKey?: string | number;
  value: unknown;
  pathParts: Array<string | number>;
  depth: number;
  filterQ: string;
  expandGen: number;
  expandAll: boolean;
  onCopyPath: (path: string) => void;
  onCopyVal: (val: unknown) => void;
}): JSX.Element | null {
  const isObj = value !== null && typeof value === 'object';
  const isArr = Array.isArray(value);
  const [openState, setOpenState] = useState<{ gen: number; open: boolean }>({
    gen: expandGen,
    open: expandAll || depth < 2,
  });

  const isOpen = openState.gen === expandGen ? openState.open : (expandAll || depth < 2 || Boolean(filterQ));

  if (filterQ && !matchesFilter(nodeKey, value, filterQ, 0)) {
    return null;
  }

  const jPath = formatJsonPath(pathParts);

  if (!isObj) {
    const valType = value === null ? 'null' : typeof value;
    const displayVal = typeof value === 'string' ? JSON.stringify(value) : String(value);
    return (
      <div class="json-tree-row" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
        <span class="json-tree-chevron empty" />
        {nodeKey !== undefined && (
          <span class="json-tree-key">
            {typeof nodeKey === 'number' ? `[${nodeKey}]` : JSON.stringify(nodeKey)}
            <span class="json-tree-colon">: </span>
          </span>
        )}
        <span class={`json-tree-val ${valType}`} title={displayVal}>
          {displayVal.length > 180 ? `${displayVal.slice(0, 180)}…` : displayVal}
        </span>
        <span class="json-tree-hover-acts">
          <button type="button" class="json-tree-mini-btn" onClick={() => onCopyPath(jPath)}>Path</button>
          <button type="button" class="json-tree-mini-btn" onClick={() => onCopyVal(value)}>Copy</button>
        </span>
      </div>
    );
  }

  const entries: Array<[string | number, unknown]> = isArr
    ? (value as unknown[]).map((v, i) => [i, v])
    : Object.entries(value as Record<string, unknown>);
  const preview = isArr ? `Array(${entries.length})` : `{ ${entries.length} keys }`;

  return (
    <div>
      <div
        class="json-tree-row expandable"
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        onClick={() => setOpenState({ gen: expandGen, open: !isOpen })}
      >
        <span class={`json-tree-chevron ${isOpen ? 'open' : ''}`}>▸</span>
        {nodeKey !== undefined && (
          <span class="json-tree-key">
            {typeof nodeKey === 'number' ? `[${nodeKey}]` : JSON.stringify(nodeKey)}
            <span class="json-tree-colon">: </span>
          </span>
        )}
        <span class="json-tree-meta">{preview}</span>
        <span class="json-tree-hover-acts" onClick={(e) => e.stopPropagation()}>
          <button type="button" class="json-tree-mini-btn" onClick={() => onCopyPath(jPath)}>Path</button>
          <button type="button" class="json-tree-mini-btn" onClick={() => onCopyVal(value)}>JSON</button>
        </span>
      </div>
      {isOpen && (
        <div>
          {entries.slice(0, 500).map(([k, v]) => (
            <JsonNode
              key={String(k)}
              nodeKey={k}
              value={v}
              pathParts={[...pathParts, k]}
              depth={depth + 1}
              filterQ={filterQ}
              expandGen={expandGen}
              expandAll={expandAll}
              onCopyPath={onCopyPath}
              onCopyVal={onCopyVal}
            />
          ))}
          {entries.length > 500 && (
            <div class="json-tree-trunc" style={{ paddingLeft: `${(depth + 1) * 14 + 22}px` }}>
              … 已省略其余 {entries.length - 500} 项（请使用上方搜索过滤定位）
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function JsonTreeView({ locale, content, onToast }: Props): JSX.Element {
  const zh = locale === 'zh-CN';
  const [filter, setFilter] = useState('');
  const [expandState, setExpandState] = useState({ gen: 0, all: false });

  const parsed = useMemo<{ ok: true; data: unknown } | { ok: false; error: string }>(() => {
    try {
      return { ok: true, data: JSON.parse(content) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
    }
  }, [content]);

  const handleCopyPath = async (p: string) => {
    await copyToClipboard(p);
    onToast(zh ? `已复制路径：${p}` : `Copied path: ${p}`, 'success');
  };

  const handleCopyVal = async (v: unknown) => {
    const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    await copyToClipboard(text);
    onToast(zh ? '已复制节点值' : 'Copied value', 'success');
  };

  if (!parsed.ok) {
    return (
      <div class="json-tree-wrap">
        <div class="json-tree-error">
          <strong>{zh ? 'JSON 解析失败' : 'JSON Parse Error'}</strong>
          <div>{parsed.error}</div>
        </div>
      </div>
    );
  }

  return (
    <div class="json-tree-wrap">
      <div class="json-tree-toolbar">
        <input
          class="sc-input"
          style={{ height: '24px', flex: 1, maxWidth: '280px' }}
          value={filter}
          placeholder={zh ? '按 Key 或 Value 过滤节点...' : 'Filter keys or values...'}
          onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
        />
        <button
          type="button"
          class="btn-secondary"
          style={{ height: '24px', fontSize: '11px', padding: '0 8px' }}
          onClick={() => setExpandState((s) => ({ gen: s.gen + 1, all: true }))}
        >
          {zh ? '全部展开' : 'Expand All'}
        </button>
        <button
          type="button"
          class="btn-secondary"
          style={{ height: '24px', fontSize: '11px', padding: '0 8px' }}
          onClick={() => setExpandState((s) => ({ gen: s.gen + 1, all: false }))}
        >
          {zh ? '折叠至2层' : 'Collapse'}
        </button>
      </div>
      <div class="json-tree-scroll">
        <JsonNode
          value={parsed.data}
          pathParts={[]}
          depth={0}
          filterQ={filter.trim().toLowerCase()}
          expandGen={expandState.gen}
          expandAll={expandState.all}
          onCopyPath={(p) => void handleCopyPath(p)}
          onCopyVal={(v) => void handleCopyVal(v)}
        />
      </div>
    </div>
  );
}
