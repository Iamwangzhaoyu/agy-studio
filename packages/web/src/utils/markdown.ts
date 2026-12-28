function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInline(line: string): string {
  const codeSlots: string[] = [];
  let out = escapeHtml(line);
  out = out.replace(/`([^`]+)`/g, (_, code: string) => {
    const idx = codeSlots.length;
    codeSlots.push(`<code>${code}</code>`);
    return `\x00AGYCODE${idx}\x00`;
  });
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  out = out.replace(/\x00AGYCODE(\d+)\x00/g, (_, idx: string) => codeSlots[Number(idx)] ?? '');
  return out;
}

function splitTableCells(row: string): string[] {
  const trimmed = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function parseTableAlignments(sepLine: string): Array<'left' | 'center' | 'right'> | null {
  const trimmed = sepLine.trim();
  if (!trimmed.includes('|') && !/^:?-{3,}:?$/.test(trimmed)) return null;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return null;
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null;
    if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
    else if (c.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

/**
 * Lightweight XSS-safe Markdown-to-HTML renderer (zero external deps).
 * Supports headings (h1-h6), GFM tables, ordered/unordered/task lists,
 * strikethrough, bold/italic/code, links (https? only), blockquotes, and hr.
 */
export function renderMarkdownSafe(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const html: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];
  let listType: 'ul' | 'ol' | null = null;

  const flushList = () => {
    if (listType) {
      html.push(`</${listType}>`);
      listType = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().startsWith('```')) {
      flushList();
      if (inCode) {
        html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (trimmed === '') {
      flushList();
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
      flushList();
      html.push('<hr />');
      continue;
    }

    // Headings h1-h6
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushList();
      const lvl = heading[1].length;
      html.push(`<h${lvl}>${renderInline(heading[2])}</h${lvl}>`);
      continue;
    }

    // GFM Table: header row + separator row
    if (line.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1]);
      if (aligns) {
        flushList();
        const headers = splitTableCells(line);
        const colCount = Math.max(headers.length, aligns.length);
        const ths = Array.from({ length: colCount }, (_, c) => {
          const align = aligns[c] || 'left';
          const style = align !== 'left' ? ` style="text-align:${align}"` : '';
          return `<th${style}>${renderInline(headers[c] ?? '')}</th>`;
        }).join('');
        const bodyRows: string[] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
          const cells = splitTableCells(lines[i]);
          const tds = Array.from({ length: colCount }, (_, c) => {
            const align = aligns[c] || 'left';
            const style = align !== 'left' ? ` style="text-align:${align}"` : '';
            return `<td${style}>${renderInline(cells[c] ?? '')}</td>`;
          }).join('');
          bodyRows.push(`<tr>${tds}</tr>`);
          i++;
        }
        i--; // compensate for loop increment
        html.push(
          `<table class="md-table"><thead><tr>${ths}</tr></thead><tbody>${bodyRows.join('')}</tbody></table>`,
        );
        continue;
      }
    }

    // Task list item (- [x] / - [ ])
    const taskLi = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (taskLi) {
      if (listType !== 'ul') {
        flushList();
        html.push('<ul class="md-task-list">');
        listType = 'ul';
      }
      const checked = taskLi[1].toLowerCase() === 'x';
      html.push(
        `<li class="md-task-item"><input type="checkbox" disabled${checked ? ' checked' : ''} /> <span>${renderInline(taskLi[2])}</span></li>`,
      );
      continue;
    }

    // Unordered list item
    const uli = line.match(/^\s*[-*+]\s+(.*)$/);
    if (uli) {
      if (listType !== 'ul') {
        flushList();
        html.push('<ul>');
        listType = 'ul';
      }
      html.push(`<li>${renderInline(uli[1])}</li>`);
      continue;
    }

    // Ordered list item
    const oli = line.match(/^\s*\d+\.\s+(.*)$/);
    if (oli) {
      if (listType !== 'ol') {
        flushList();
        html.push('<ol>');
        listType = 'ol';
      }
      html.push(`<li>${renderInline(oli[1])}</li>`);
      continue;
    }

    flushList();
    if (line.startsWith('> ')) {
      html.push(`<blockquote>${renderInline(line.slice(2))}</blockquote>`);
    } else {
      html.push(`<p>${renderInline(line)}</p>`);
    }
  }

  flushList();
  if (inCode) {
    html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
  }

  return html.join('\n');
}
