import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  snippetCompletion,
} from '@codemirror/autocomplete';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { vue } from '@codemirror/lang-vue';
import { yaml } from '@codemirror/lang-yaml';
import {
  EditorSelection,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state';
import {
  copyLineDown,
  copyLineUp,
  deleteLine,
  moveLineDown,
  moveLineUp,
  toggleComment,
} from '@codemirror/commands';
import { foldAll, foldKeymap, unfoldAll } from '@codemirror/language';
import { selectNextOccurrence, selectSelectionMatches } from '@codemirror/search';
import {
  crosshairCursor,
  Decoration,
  type DecorationSet,
  EditorView,
  gutter,
  GutterMarker,
  highlightTrailingWhitespace,
  keymap,
  rectangularSelection,
  scrollPastEnd,
  ViewPlugin,
  WidgetType,
  type ViewUpdate,
} from '@codemirror/view';
import type {
  EditorDiagnostic,
  EditorFeatureSettings,
  GitBlameLineInfo,
  GitGutterChange,
  Locale,
  LspCompleteResult,
  NpmDepItem,
  PathCompletionItem,
} from '@shared/types';
import { bridge } from '../api';
import { AGY_DRAG_MIME, isInternalDragActive } from '../components/FileTree';
import { getExtraLanguageExtension } from './extraLanguages';

export function getLanguageExtension(language: string): Extension[] {
  switch (language) {
    case 'vue':
      return [
        vue({
          base: html({
            matchClosingTags: true,
            autoCloseTags: false,
            nestedLanguages: [
              {
                tag: 'script',
                attrs: (a) => a.lang === 'ts' || a.lang === 'typescript',
                parser: javascript({ typescript: true }).language.parser,
              },
              {
                tag: 'script',
                attrs: (a) => a.lang === 'tsx',
                parser: javascript({ typescript: true, jsx: true }).language.parser,
              },
              {
                tag: 'script',
                attrs: (a) => a.lang === 'jsx',
                parser: javascript({ jsx: true }).language.parser,
              },
              {
                tag: 'style',
                attrs: (a) =>
                  !a.lang ||
                  a.lang === 'css' ||
                  a.lang === 'scss' ||
                  a.lang === 'sass' ||
                  a.lang === 'less',
                parser: css().language.parser,
              },
            ],
          }),
        }),
      ];
    case 'typescript':
      return [javascript({ typescript: true })];
    case 'tsx':
      return [javascript({ typescript: true, jsx: true })];
    case 'javascript':
      return [javascript()];
    case 'jsx':
      return [javascript({ jsx: true })];
    case 'python':
      return [python()];
    case 'css':
      return [css()];
    case 'html':
    case 'xml':
      return [html()];
    case 'json':
      return [json()];
    case 'markdown':
      return [markdown()];
    case 'yaml':
      return [yaml()];
    case 'sql':
      return [sql()];
    default:
      return getExtraLanguageExtension(language);
  }
}

// =========================================================================
// Localized CodeMirror Search Panel (Cmd+F / Cmd+H) Phrases (zh-CN / en-US)
// =========================================================================

const ZH_CM_PHRASES: Record<string, string> = {
  Find: '查找内容...',
  Replace: '替换为...',
  next: '下一个',
  previous: '上一个',
  all: '全选匹配',
  'match case': '区分大小写',
  'by word': '全字匹配',
  regexp: '正则表达式',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
  'current match': '当前匹配',
  'replaced $ matches': '已替换 $ 处',
  'replaced match on line $': '已替换第 $ 行匹配',
  'on line': '位于第',
};

export function getSearchPhrases(locale: Locale): Extension {
  return locale === 'zh-CN' ? EditorState.phrases.of(ZH_CM_PHRASES) : EditorState.phrases.of({});
}

// =========================================================================
// Prevent Internal File/Tab Drag from Inserting File Path into CodeMirror!
// =========================================================================

export function buildInternalDragGuard(): Extension {
  return EditorView.domEventHandlers({
    dragover(event) {
      if (isInternalDragActive() || event.dataTransfer?.types.includes(AGY_DRAG_MIME)) {
        event.preventDefault();
        return true;
      }
      return false;
    },
    drop(event) {
      if (isInternalDragActive() || event.dataTransfer?.types.includes(AGY_DRAG_MIME)) {
        event.preventDefault();
        return true;
      }
      return false;
    },
  });
}

// =========================================================================
// 1. Indent Rainbow (oderwat.indent-rainbow) + Indenticator (sirtori.indenticator)
// =========================================================================

export interface ActiveIndentBlock {
  activeIndentLevel: number;
  activeBlockStart: number;
  activeBlockEnd: number;
}

export function computeActiveIndentBlock(
  getLineText: (lineNumber: number) => string,
  totalLines: number,
  cursorLineNumber: number,
  tabSize: number,
  maxScan = 120,
): ActiveIndentBlock {
  const step = Math.max(2, tabSize);
  const getIndentWidth = (text: string) => {
    const m = text.match(/^[ \t]+/);
    if (!m) return 0;
    let w = 0;
    for (const ch of m[0]) w += ch === '\t' ? step : 1;
    return w;
  };
  if (cursorLineNumber < 1 || cursorLineNumber > totalLines) {
    return { activeIndentLevel: -1, activeBlockStart: -1, activeBlockEnd: -1 };
  }
  const curWidth = getIndentWidth(getLineText(cursorLineNumber));
  const curLevel = Math.floor(curWidth / step);
  if (curLevel <= 0) {
    return { activeIndentLevel: -1, activeBlockStart: -1, activeBlockEnd: -1 };
  }
  const minWidth = curLevel * step;
  let start = cursorLineNumber;
  let end = cursorLineNumber;
  for (let ln = cursorLineNumber - 1; ln >= Math.max(1, cursorLineNumber - maxScan); ln--) {
    const txt = getLineText(ln);
    if (txt.trim() === '' || getIndentWidth(txt) >= minWidth) start = ln;
    else break;
  }
  for (let ln = cursorLineNumber + 1; ln <= Math.min(totalLines, cursorLineNumber + maxScan); ln++) {
    const txt = getLineText(ln);
    if (txt.trim() === '' || getIndentWidth(txt) >= minWidth) end = ln;
    else break;
  }
  return { activeIndentLevel: curLevel - 1, activeBlockStart: start, activeBlockEnd: end };
}

function buildIndentRainbowAndGuides(tabSize: number, rainbow: boolean, guides: boolean): Extension {
  const rainbowClasses = ['cm-indent-r0', 'cm-indent-r1', 'cm-indent-r2', 'cm-indent-r3'];
  const step = Math.max(2, tabSize);

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged || (guides && update.selectionSet)) {
          this.decorations = this.compute(update.view);
        }
      }
      compute(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();

        // Determine active block indent level for Indenticator
        let activeIndentLevel = -1;
        let activeBlockStart = -1;
        let activeBlockEnd = -1;
        if (guides) {
          const headLine = view.state.doc.lineAt(view.state.selection.main.head);
          const block = computeActiveIndentBlock(
            (ln) => view.state.doc.line(ln).text,
            view.state.doc.lines,
            headLine.number,
            step,
          );
          activeIndentLevel = block.activeIndentLevel;
          activeBlockStart = block.activeBlockStart;
          activeBlockEnd = block.activeBlockEnd;
        }

        for (const { from, to } of view.visibleRanges) {
          let pos = from;
          while (pos <= to) {
            const line = view.state.doc.lineAt(pos);
            const match = line.text.match(/^[ \t]+/);
            if (match) {
              const ws = match[0];
              const inActiveBlock =
                guides && line.number >= activeBlockStart && line.number <= activeBlockEnd;
              if (ws.includes('\t')) {
                for (let i = 0; i < ws.length; i++) {
                  const cls: string[] = [];
                  if (rainbow) cls.push(rainbowClasses[i % rainbowClasses.length]);
                  if (guides) {
                    cls.push(inActiveBlock && i === activeIndentLevel ? 'cm-indent-guide-active' : 'cm-indent-guide');
                  }
                  if (cls.length > 0) {
                    builder.add(line.from + i, line.from + i + 1, Decoration.mark({ class: cls.join(' ') }));
                  }
                }
              } else {
                const levels = Math.floor(ws.length / step);
                for (let lvl = 0; lvl < levels; lvl++) {
                  const s = line.from + lvl * step;
                  const e = s + step;
                  const cls: string[] = [];
                  if (rainbow) cls.push(rainbowClasses[lvl % rainbowClasses.length]);
                  if (guides) {
                    cls.push(inActiveBlock && lvl === activeIndentLevel ? 'cm-indent-guide-active' : 'cm-indent-guide');
                  }
                  if (cls.length > 0) {
                    builder.add(s, e, Decoration.mark({ class: cls.join(' ') }));
                  }
                }
              }
            }
            pos = line.to + 1;
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );
}

// =========================================================================
// 2. Highlight Matching Tag (vincaslt.highlight-matching-tag) — O(1) Fast Path!
// =========================================================================

const matchingTagMark = Decoration.mark({ class: 'cm-matching-tag-highlight' });

interface TagToken {
  name: string;
  isClosing: boolean;
  isSelfClosing: boolean;
  start: number;
  end: number;
  nameFrom: number;
  nameTo: number;
}

function findTagAround(text: string, pos: number): TagToken | null {
  const windowStart = Math.max(0, pos - 240);
  const windowEnd = Math.min(text.length, pos + 240);
  const slice = text.slice(windowStart, windowEnd);
  const re = /<(\/?)([A-Za-z][A-Za-z0-9._:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(slice))) {
    const start = windowStart + m.index;
    const end = start + m[0].length;
    const isClosing = m[1] === '/';
    const name = m[2];
    const isSelfClosing = m[4] === '/';
    const nameFrom = start + 1 + (isClosing ? 1 : 0);
    const nameTo = nameFrom + name.length;
    if (pos >= start && pos <= end && !isSelfClosing) {
      return { name, isClosing, isSelfClosing, start, end, nameFrom, nameTo };
    }
  }
  return null;
}

function findMatchingTagPair(text: string, token: TagToken): TagToken | null {
  const escaped = token.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<(\\/?)(${escaped})(?=[\\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*?)(\\/?)>`, 'g');
  const all: TagToken[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index;
    const end = start + m[0].length;
    const isClosing = m[1] === '/';
    const isSelfClosing = m[4] === '/';
    if (isSelfClosing) continue;
    const nameFrom = start + 1 + (isClosing ? 1 : 0);
    all.push({
      name: m[2],
      isClosing,
      isSelfClosing,
      start,
      end,
      nameFrom,
      nameTo: nameFrom + m[2].length,
    });
  }

  const idx = all.findIndex((t) => t.start === token.start);
  if (idx === -1) return null;

  if (!token.isClosing) {
    let depth = 0;
    for (let i = idx + 1; i < all.length; i++) {
      if (!all[i].isClosing) depth++;
      else if (depth === 0) return all[i];
      else depth--;
    }
  } else {
    let depth = 0;
    for (let i = idx - 1; i >= 0; i--) {
      if (all[i].isClosing) depth++;
      else if (depth === 0) return all[i];
      else depth--;
    }
  }
  return null;
}

function buildMatchingTagHighlight(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet) {
          this.decorations = this.compute(update.view);
        }
      }
      compute(view: EditorView): DecorationSet {
        const doc = view.state.doc;
        if (doc.length > 120000) return Decoration.none;
        const head = view.state.selection.main.head;
        // O(1) fast bailout: check only current line first to avoid full-doc allocation on every cursor move!
        const curLine = doc.lineAt(head);
        if (!curLine.text.includes('<') && !curLine.text.includes('>')) {
          return Decoration.none;
        }
        const localStart = Math.max(0, head - 200);
        const localEnd = Math.min(doc.length, head + 200);
        const localSlice = doc.sliceString(localStart, localEnd);
        const localTag = findTagAround(localSlice, head - localStart);
        if (!localTag) return Decoration.none;

        const docText = doc.toString();
        const openMatch = findTagAround(docText, head);
        if (!openMatch) return Decoration.none;
        const pair = findMatchingTagPair(docText, openMatch);
        if (!pair) return Decoration.none;

        const ranges = [
          { from: openMatch.nameFrom, to: openMatch.nameTo },
          { from: pair.nameFrom, to: pair.nameTo },
        ].sort((a, b) => a.from - b.from);

        const builder = new RangeSetBuilder<Decoration>();
        for (const r of ranges) {
          if (r.from < r.to) builder.add(r.from, r.to, matchingTagMark);
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );
}

// =========================================================================
// 3. Auto Close Tag (formulahendry.auto-close-tag)
// =========================================================================

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function buildAutoCloseTag(): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (text !== '>' || from !== to) return false;
    const line = view.state.doc.lineAt(from);
    const before = line.text.slice(0, from - line.from);
    // Ignore self-closing `/>`, arrow functions `=>`, comparison `>=`, closing tags `</div`
    if (before.endsWith('/') || before.endsWith('=')) return false;

    const match = before.match(/<([A-Za-z][A-Za-z0-9._:-]*)(?:\s[^<>]*)?$/);
    if (!match) return false;
    const tagName = match[1];
    if (VOID_HTML_TAGS.has(tagName.toLowerCase())) return false;

    // Avoid closing TypeScript generics like `ref<string>` or `Array<Foo>`
    const beforeTagIdx = before.length - match[0].length;
    const charBeforeLt = beforeTagIdx > 0 ? before[beforeTagIdx - 1] : '';
    if (/[A-Za-z0-9_$)\]]/.test(charBeforeLt)) return false;

    const after = line.text.slice(from - line.from);
    if (after.startsWith(`</${tagName}>`)) return false;

    view.dispatch({
      changes: { from, to, insert: `></${tagName}>` },
      selection: { anchor: from + 1 },
    });
    return true;
  });
}

// =========================================================================
// 4. Auto Rename Tag (formulahendry.auto-rename-tag)
// =========================================================================

function buildAutoRenameTag(): Extension {
  let syncing = false;
  return EditorView.updateListener.of((update) => {
    if (syncing || !update.docChanged) return;
    if (update.startState.doc.length > 100000) return;

    let editedPos = -1;
    update.changes.iterChanges((fromA, toA) => {
      if (editedPos === -1 && toA - fromA <= 30) editedPos = fromA;
    });
    if (editedPos === -1) return;

    // Fast line check before full-doc toString
    const lineText = update.startState.doc.lineAt(editedPos).text;
    if (!lineText.includes('<')) return;

    const oldDoc = update.startState.doc.toString();
    const oldToken = findTagAround(oldDoc, editedPos);
    if (!oldToken) return;
    if (editedPos < oldToken.nameFrom || editedPos > oldToken.nameTo) return;

    const oldPair = findMatchingTagPair(oldDoc, oldToken);
    if (!oldPair) return;

    const newPos = update.changes.mapPos(editedPos);
    const newDoc = update.state.doc.toString();
    const newToken = findTagAround(newDoc, newPos);
    if (!newToken || newToken.isClosing !== oldToken.isClosing || newToken.name === oldToken.name) return;

    const mappedFrom = update.changes.mapPos(oldPair.nameFrom);
    const mappedTo = update.changes.mapPos(oldPair.nameTo);
    if (newDoc.slice(mappedFrom, mappedTo) !== oldToken.name) return;

    syncing = true;
    try {
      update.view.dispatch({
        changes: { from: mappedFrom, to: mappedTo, insert: newToken.name },
      });
    } finally {
      syncing = false;
    }
  });
}

// =========================================================================
// 5. Template String Converter (meganrogge.template-string-converter)
// =========================================================================

function buildTemplateStringConverter(): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (text !== '{' || from !== to || from === 0) return false;
    const line = view.state.doc.lineAt(from);
    const beforeCursor = line.text.slice(0, from - line.from);
    if (!beforeCursor.endsWith('$')) return false;

    const afterCursor = line.text.slice(from - line.from);
    let openIdx = -1;
    let quoteChar = '';
    for (let i = beforeCursor.length - 2; i >= 0; i--) {
      const ch = beforeCursor[i];
      if ((ch === "'" || ch === '"') && beforeCursor[i - 1] !== '\\') {
        openIdx = i;
        quoteChar = ch;
        break;
      }
      if (ch === '`') return false;
    }
    if (openIdx === -1) return false;

    let closeIdx = -1;
    for (let i = 0; i < afterCursor.length; i++) {
      if (afterCursor[i] === quoteChar && afterCursor[i - 1] !== '\\') {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx === -1) return false;

    const openPos = line.from + openIdx;
    const closePos = from + closeIdx;
    view.dispatch({
      changes: [
        { from: openPos, to: openPos + 1, insert: '`' },
        { from, to, insert: '{}' },
        { from: closePos, to: closePos + 1, insert: '`' },
      ],
      selection: { anchor: from + 1 },
    });
    return true;
  });
}

// =========================================================================
// 6. Turbo Console Log (chakrounanas.turbo-console-log) — Insert & Clean All
// =========================================================================

const TURBO_LOG_RESERVED_KEYWORDS = new Set([
  'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default', 'from', 'as',
  'new', 'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'void', 'delete',
  'in', 'of', 'await', 'async', 'yield', 'this', 'super', 'null', 'undefined', 'true', 'false',
  'interface', 'type', 'enum', 'extends', 'implements', 'public', 'private', 'protected', 'readonly', 'static', 'abstract',
  'def', 'lambda', 'pass', 'raise', 'with', 'elif', 'None', 'True', 'False', 'and', 'or', 'not', 'is', 'global', 'nonlocal', 'assert', 'del', 'print',
]);

export function insertTurboConsoleLog(view: EditorView, language: string, fileName: string): void {
  const sel = view.state.selection.main;
  const line = view.state.doc.lineAt(sel.head);
  let varName = view.state.sliceDoc(sel.from, sel.to).trim();
  if (!varName) {
    const word = view.state.wordAt(sel.head);
    const candidate = word ? view.state.sliceDoc(word.from, word.to).trim() : '';
    varName = candidate && !TURBO_LOG_RESERVED_KEYWORDS.has(candidate) && /^[A-Za-z_$][\w$]*$/.test(candidate)
      ? candidate
      : 'value';
  } else if (TURBO_LOG_RESERVED_KEYWORDS.has(varName)) {
    varName = 'value';
  }
  const indent = (line.text.match(/^[ \t]*/) || [''])[0];
  const stmt =
    language === 'python'
      ? `${indent}print(f"🚀 [${fileName}:${line.number}] ${varName} =", ${varName})`
      : `${indent}console.log('🚀 [${fileName}:${line.number}] ${varName}:', ${varName});`;

  view.dispatch({
    changes: { from: line.to, to: line.to, insert: `\n${stmt}` },
    selection: { anchor: line.to + 1 + stmt.length },
  });
  view.focus();
}

export function removeAllTurboLogs(view: EditorView): number {
  const doc = view.state.doc;
  const changes: Array<{ from: number; to: number }> = [];
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    if (/^\s*(?:console\.log\(['"`]🚀|print\(f?["']🚀)/.test(line.text)) {
      const from = i > 1 ? line.from - 1 : line.from;
      const to = i > 1 ? line.to : Math.min(doc.length, line.to + 1);
      changes.push({ from, to });
    }
  }
  if (changes.length > 0) {
    view.dispatch({ changes });
  }
  return changes.length;
}

// =========================================================================
// 7. GitLens Current-Line Inline Blame Extension (eamodio.gitlens)
// =========================================================================

export const setBlameMapEffect = StateEffect.define<Map<number, GitBlameLineInfo>>();

function formatRelativeTime(unixSec: number): string {
  if (!unixSec) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSec);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  if (diff < 86400 * 365) return `${Math.floor(diff / (86400 * 30))} 个月前`;
  return `${Math.floor(diff / (86400 * 365))} 年前`;
}

class GitBlameWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly info: GitBlameLineInfo,
    readonly onClick?: (info: GitBlameLineInfo, rect: DOMRect) => void,
  ) {
    super();
  }
  eq(other: GitBlameWidget) {
    return other.text === this.text && other.info.commit === this.info.commit;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-git-blame-inline';
    span.textContent = this.text;
    if (this.onClick && this.info.commit && !/^0+$/.test(this.info.commit)) {
      span.style.cursor = 'pointer';
      span.title = '点击查看 Commit 详情与 Diff';
      span.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.onClick?.(this.info, span.getBoundingClientRect());
      });
      span.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    }
    return span;
  }
  ignoreEvent() {
    return true;
  }
}

export function buildGitBlameExtension(
  onClickBlame?: (info: GitBlameLineInfo, rect: DOMRect) => void,
): Extension {
  const blameMapField = StateField.define<Map<number, GitBlameLineInfo>>({
    create: () => new Map(),
    update(value, tr) {
      for (const e of tr.effects) {
        if (e.is(setBlameMapEffect)) return e.value;
      }
      if (tr.docChanged && value.size > 0) {
        const remapped = new Map<number, GitBlameLineInfo>();
        const oldDoc = tr.startState.doc;
        const newDoc = tr.state.doc;
        for (const [oldLineNum, info] of value.entries()) {
          if (oldLineNum < 1 || oldLineNum > oldDoc.lines) continue;
          const oldFrom = oldDoc.line(oldLineNum).from;
          const mappedPos = tr.changes.mapPos(oldFrom, 1);
          if (mappedPos >= 0 && mappedPos <= newDoc.length) {
            const newLineNum = newDoc.lineAt(mappedPos).number;
            if (!remapped.has(newLineNum)) {
              remapped.set(newLineNum, { ...info, line: newLineNum });
            }
          }
        }
        return remapped;
      }
      return value;
    },
  });

  const blameDecoPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }
      update(update: ViewUpdate) {
        if (
          update.selectionSet ||
          update.docChanged ||
          update.transactions.some((t) => t.effects.some((e) => e.is(setBlameMapEffect)))
        ) {
          this.decorations = this.compute(update.view);
        }
      }
      compute(view: EditorView): DecorationSet {
        const map = view.state.field(blameMapField, false);
        if (!map || map.size === 0) return Decoration.none;
        const headLine = view.state.doc.lineAt(view.state.selection.main.head);
        const info = map.get(headLine.number);
        if (!info) return Decoration.none;
        const rel = info.authorTime ? ` · ${formatRelativeTime(info.authorTime)}` : '';
        const summary = info.summary ? ` · ${info.summary.slice(0, 64)}` : '';
        const label = `   ${info.author}${rel}${summary}`;
        const builder = new RangeSetBuilder<Decoration>();
        builder.add(
          headLine.to,
          headLine.to,
          Decoration.widget({ widget: new GitBlameWidget(label, info, onClickBlame), side: 1 }),
        );
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );

  return [blameMapField, blameDecoPlugin];
}

// =========================================================================
// 8. ErrorLens Inline Diagnostics Extension (usernamehw.errorlens + ESLint)
// =========================================================================

export const setDiagnosticsEffect = StateEffect.define<EditorDiagnostic[]>();

class ErrorLensWidget extends WidgetType {
  constructor(
    readonly severity: 'error' | 'warning',
    readonly message: string,
  ) {
    super();
  }
  eq(other: ErrorLensWidget) {
    return other.severity === this.severity && other.message === this.message;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = `cm-errorlens-widget ${this.severity}`;
    span.textContent = `${this.severity === 'error' ? '✖' : '⚠'} ${this.message}`;
    return span;
  }
}

export function buildErrorLensExtension(): Extension {
  return StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decos, tr) {
      if (tr.docChanged) {
        decos = decos.map(tr.changes);
      }
      for (const e of tr.effects) {
        if (e.is(setDiagnosticsEffect)) {
          const diags = e.value;
          if (!diags || diags.length === 0) return Decoration.none;
          // Group by line, keeping highest severity per line
          const doc = tr.state.doc;
          const byLine = new Map<number, EditorDiagnostic>();
          const items: Array<{ from: number; to: number; order: number; deco: Decoration }> = [];
          for (const d of diags) {
            if (d.line < 1 || d.line > doc.lines) continue;
            const prev = byLine.get(d.line);
            if (!prev || (prev.severity !== 'error' && d.severity === 'error')) {
              byLine.set(d.line, d);
            }
            if (d.col && d.col >= 1) {
              const sLine = doc.line(d.line);
              const from = Math.min(sLine.to, sLine.from + Math.max(0, d.col - 1));
              let to = from;
              if (d.endLine && d.endLine >= d.line && d.endLine <= doc.lines && d.endCol && d.endCol >= 1) {
                const eLine = doc.line(d.endLine);
                to = Math.min(eLine.to, eLine.from + Math.max(0, d.endCol - 1));
              } else if (from < sLine.to) {
                const rest = sLine.text.slice(from - sLine.from);
                const wm = rest.match(/^[\w$]+/);
                to = Math.min(sLine.to, from + (wm ? wm[0].length : 1));
              }
              if (from < to) {
                items.push({
                  from,
                  to,
                  order: 1,
                  deco: Decoration.mark({
                    class: d.severity === 'error' ? 'cm-lsp-underline-error' : 'cm-lsp-underline-warning',
                  }),
                });
              }
            }
          }
          for (const [lineNum, diag] of byLine.entries()) {
            const line = doc.line(lineNum);
            items.push({
              from: line.from,
              to: line.from,
              order: 0,
              deco: Decoration.line({
                class: diag.severity === 'error' ? 'cm-errorlens-line-error' : 'cm-errorlens-line-warning',
              }),
            });
            items.push({
              from: line.to,
              to: line.to,
              order: 2,
              deco: Decoration.widget({
                widget: new ErrorLensWidget(diag.severity, diag.message.slice(0, 120)),
                side: 1,
              }),
            });
          }
          items.sort((a, b) => a.from - b.from || a.order - b.order || a.to - b.to);
          const builder = new RangeSetBuilder<Decoration>();
          for (const it of items) builder.add(it.from, it.to, it.deco);
          return builder.finish();
        }
      }
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

// =========================================================================
// 9. Comprehensive Vue 3 + ES7 React + JS/TS + Python Snippets
//    (vscode-vue3-snippets + es7-react-js-snippets + javascriptsnippets)
// =========================================================================

const VUE3_SNIPPETS: Completion[] = [
  snippetCompletion(
    `<script setup lang="ts">\nimport { ref } from 'vue';\n\nconst \${1:count} = ref(\${2:0});\n</script>\n\n<template>\n  <div>\${3}</div>\n</template>\n\n<style scoped>\n</style>`,
    { label: 'vbase', detail: 'Vue 3 <script setup> SFC', type: 'keyword' },
  ),
  snippetCompletion(`const \${1:state} = ref<\${2:string}>(\${3:''});`, {
    label: 'vref',
    detail: 'Vue 3 ref<T>()',
    type: 'keyword',
  }),
  snippetCompletion(`const \${1:state} = reactive({\n  \${2:key}: \${3:value},\n});`, {
    label: 'vreactive',
    detail: 'Vue 3 reactive()',
    type: 'keyword',
  }),
  snippetCompletion(`const \${1:derived} = computed(() => \${2});`, {
    label: 'vcomp',
    detail: 'Vue 3 computed()',
    type: 'keyword',
  }),
  snippetCompletion(`watch(\${1:source}, (newVal, oldVal) => {\n  \${2}\n});`, {
    label: 'vwatch',
    detail: 'Vue 3 watch()',
    type: 'keyword',
  }),
  snippetCompletion(`watchEffect(() => {\n  \${1}\n});`, {
    label: 'vwatcheffect',
    detail: 'Vue 3 watchEffect()',
    type: 'keyword',
  }),
  snippetCompletion(`onMounted(() => {\n  \${1}\n});`, {
    label: 'vonmounted',
    detail: 'Vue 3 onMounted()',
    type: 'keyword',
  }),
  snippetCompletion(`const props = defineProps<{\n  \${1:title}: \${2:string};\n}>();`, {
    label: 'vprops',
    detail: 'Vue 3 defineProps<T>()',
    type: 'keyword',
  }),
  snippetCompletion(`const emit = defineEmits<{\n  (e: '\${1:change}', value: \${2:string}): void;\n}>();`, {
    label: 'vemits',
    detail: 'Vue 3 defineEmits<T>()',
    type: 'keyword',
  }),
  snippetCompletion(`<div v-for="(\${1:item}, index) in \${2:list}" :key="\${1:item}.id">\n  \${3}\n</div>`, {
    label: 'vfor',
    detail: 'Vue 3 v-for loop',
    type: 'keyword',
  }),
  snippetCompletion(`export const use\${1:App}Store = defineStore('\${2:app}', () => {\n  const \${3:state} = ref(\${4:null});\n  return { \${3:state} };\n});`, {
    label: 'vpinia',
    detail: 'Pinia setup store',
    type: 'keyword',
  }),
];

const REACT_JS_SNIPPETS: Completion[] = [
  snippetCompletion(
    `export function \${1:Component}() {\n  return (\n    <div>\${2}</div>\n  );\n}`,
    { label: 'rfc', detail: 'React Function Component', type: 'keyword' },
  ),
  snippetCompletion(
    `const \${1:Component} = () => {\n  return (\n    <div>\${2}</div>\n  );\n};\n\nexport default \${1:Component};`,
    { label: 'rafce', detail: 'React Arrow Component Export', type: 'keyword' },
  ),
  snippetCompletion(`const [\${1:state}, set\${2:State}] = useState(\${3:null});`, {
    label: 'usestate',
    detail: 'React useState Hook',
    type: 'keyword',
  }),
  snippetCompletion(`useEffect(() => {\n  \${1}\n}, [\${2}]);`, {
    label: 'useeffect',
    detail: 'React useEffect Hook',
    type: 'keyword',
  }),
  snippetCompletion(`const \${1:memoized} = useMemo(() => \${2}, [\${3}]);`, {
    label: 'usememo',
    detail: 'React useMemo Hook',
    type: 'keyword',
  }),
  snippetCompletion(`const \${1:handler} = useCallback((\${2}) => {\n  \${3}\n}, [\${4}]);`, {
    label: 'usecallback',
    detail: 'React useCallback Hook',
    type: 'keyword',
  }),
  snippetCompletion(`const \${1:ref} = useRef<\${2:HTMLDivElement}>(null);`, {
    label: 'useref',
    detail: 'React useRef Hook',
    type: 'keyword',
  }),
  snippetCompletion(`import \${2:moduleName} from '\${1:module}';`, {
    label: 'imp',
    detail: 'ES6 import default',
    type: 'keyword',
  }),
  snippetCompletion(`import { \${2:member} } from '\${1:module}';`, {
    label: 'imd',
    detail: 'ES6 import destructured',
    type: 'keyword',
  }),
  snippetCompletion(`console.log('\${1:label}:', \${2:value});`, {
    label: 'clg',
    detail: 'console.log()',
    type: 'keyword',
  }),
  snippetCompletion(`console.warn('\${1:warn}:', \${2:value});`, {
    label: 'clw',
    detail: 'console.warn()',
    type: 'keyword',
  }),
  snippetCompletion(`console.error('\${1:error}:', \${2:err});`, {
    label: 'cle',
    detail: 'console.error()',
    type: 'keyword',
  }),
  snippetCompletion(`const \${1:fn} = async (\${2:params}) => {\n  \${3}\n};`, {
    label: 'afn',
    detail: 'Async arrow function',
    type: 'keyword',
  }),
  snippetCompletion(`try {\n  \${1}\n} catch (err) {\n  console.error(err);\n}`, {
    label: 'trycatch',
    detail: 'try / catch block',
    type: 'keyword',
  }),
  snippetCompletion(`new Promise((resolve, reject) => {\n  \${1}\n})`, {
    label: 'prom',
    detail: 'New Promise',
    type: 'keyword',
  }),
  snippetCompletion(`for (const \${1:item} of \${2:items}) {\n  \${3}\n}`, {
    label: 'fof',
    detail: 'for...of loop',
    type: 'keyword',
  }),
  snippetCompletion(`setTimeout(() => {\n  \${1}\n}, \${2:300});`, {
    label: 'sto',
    detail: 'setTimeout()',
    type: 'keyword',
  }),
];

const PYTHON_SNIPPETS: Completion[] = [
  snippetCompletion(`def \${1:func_name}(\${2:args}) -> \${3:None}:\n    \${4:pass}`, {
    label: 'def',
    detail: 'Python function',
    type: 'keyword',
  }),
  snippetCompletion(`async def \${1:func_name}(\${2:args}) -> \${3:None}:\n    \${4:pass}`, {
    label: 'adef',
    detail: 'Python async function',
    type: 'keyword',
  }),
  snippetCompletion(`class \${1:ClassName}:\n    def __init__(self, \${2:args}):\n        \${3:pass}`, {
    label: 'cls',
    detail: 'Python class',
    type: 'keyword',
  }),
  snippetCompletion(`try:\n    \${1:pass}\nexcept Exception as e:\n    \${2:raise}`, {
    label: 'try',
    detail: 'Python try/except',
    type: 'keyword',
  }),
  snippetCompletion(`if __name__ == "__main__":\n    \${1:main()}`, {
    label: 'ifmain',
    detail: 'Python main entrypoint',
    type: 'keyword',
  }),
];

// =========================================================================
// 10. Path Intellisense + npm Intellisense + Snippets Autocompletion
// =========================================================================

const NPM_CACHE_TTL_MS = 30_000;
const npmCacheByRoot = new Map<string, { items: NpmDepItem[]; fetchedAt: number }>();

export function clearNpmDepCache(): void {
  npmCacheByRoot.clear();
}

function buildCompletions(
  settings: EditorFeatureSettings,
  language: string,
  absPath?: string,
  repoRoot?: string,
): Extension[] {
  const sources: Array<(ctx: CompletionContext) => Promise<CompletionResult | null> | CompletionResult | null> = [];

  if (settings.pathIntellisense && absPath) {
    sources.push(async (ctx) => {
      const match = ctx.matchBefore(/['"]((?:\.\.?\/|@\/|~\/)[^'"]*)/);
      if (!match) return null;
      const prefix = match.text.slice(1);
      try {
        const res = await bridge.callTool<{ items: PathCompletionItem[] }>('agy_fs_complete_paths', {
          currentFile: absPath,
          prefix,
          repoRoot,
        });
        if (!res.items || res.items.length === 0) return null;
        return {
          from: match.from + 1,
          options: res.items.map((item) => ({
            label: item.label,
            apply: item.insertText,
            type: item.isDir ? 'namespace' : 'file',
            detail: item.detail,
          })),
        };
      } catch {
        return null;
      }
    });
  }

  if (settings.npmIntellisense && absPath && ['vue', 'typescript', 'tsx', 'javascript', 'jsx'].includes(language)) {
    sources.push(async (ctx) => {
      const match = ctx.matchBefore(/(?:from\s+|import\s+|require\s*\(\s*)['"]([a-zA-Z0-9@_/-]*)/);
      if (!match) return null;
      const quoteIdx = Math.max(match.text.lastIndexOf("'"), match.text.lastIndexOf('"'));
      if (quoteIdx === -1) return null;
      const typed = match.text.slice(quoteIdx + 1);
      if (typed.startsWith('.') || typed.startsWith('@/') || typed.startsWith('~/')) return null;

      const cacheKey = repoRoot || absPath.slice(0, absPath.lastIndexOf('/'));
      const cached = npmCacheByRoot.get(cacheKey);
      let deps = cached && Date.now() - cached.fetchedAt < NPM_CACHE_TTL_MS ? cached.items : undefined;
      if (!deps) {
        try {
          const res = await bridge.callTool<{ items: NpmDepItem[] }>('agy_fs_npm_deps', {
            currentFile: absPath,
            repoRoot,
          });
          deps = res.items || [];
          npmCacheByRoot.set(cacheKey, { items: deps, fetchedAt: Date.now() });
        } catch {
          return null;
        }
      }
      if (!deps.length) return null;
      const filtered = typed
        ? deps.filter((d) => d.name.toLowerCase().includes(typed.toLowerCase()))
        : deps;
      if (!filtered.length) return null;

      return {
        from: match.from + quoteIdx + 1,
        options: filtered.slice(0, 40).map((d) => ({
          label: d.name,
          type: 'package',
          detail: `${d.kind} ${d.version}`,
        })),
      };
    });
  }

  const lspSupported = ['typescript', 'tsx', 'javascript', 'jsx', 'vue', 'python'].includes(language);
  const enableLspComplete = settings.lspEnabled !== false && Boolean(absPath) && lspSupported;
  const snippets = settings.codeSnippets
    ? language === 'python'
      ? PYTHON_SNIPPETS
      : language === 'vue'
        ? [...VUE3_SNIPPETS, ...REACT_JS_SNIPPETS]
        : ['typescript', 'tsx', 'javascript', 'jsx'].includes(language)
          ? [...REACT_JS_SNIPPETS, ...VUE3_SNIPPETS]
          : []
    : [];

  if (enableLspComplete || snippets.length > 0) {
    sources.push(async (ctx) => {
      const word = ctx.matchBefore(/[\w$]+/);
      const charBefore = ctx.pos > 0 ? ctx.state.sliceDoc(ctx.pos - 1, ctx.pos) : '';
      const isTrigger = charBefore === '.' || charBefore === ':';
      if (!word && !isTrigger && !ctx.explicit) return null;
      if (word && word.from === word.to && !isTrigger && !ctx.explicit) return null;
      const from = word ? word.from : ctx.pos;
      const options: Completion[] = [];
      const seen = new Set<string>();

      if (enableLspComplete && absPath) {
        await new Promise<void>((r) => setTimeout(r, 150));
        if (ctx.aborted) return null;
        try {
          const lineObj = ctx.state.doc.lineAt(ctx.pos);
          const res = await Promise.race<LspCompleteResult | null>([
            bridge.callTool<LspCompleteResult>('agy_lsp_complete', {
              absPath,
              line: lineObj.number,
              col: ctx.pos - lineObj.from + 1,
              workspaceRoot: repoRoot,
            }),
            new Promise<null>((r) => setTimeout(() => r(null), 800)),
          ]);
          if (ctx.aborted) return null;
          if (res?.items?.length) {
            for (const item of res.items) {
              if (!item.label || seen.has(item.label)) continue;
              seen.add(item.label);
              options.push({
                label: item.label,
                type: item.kind || 'variable',
                detail: item.detail,
                info: item.documentation,
                apply: item.insertText && item.insertText !== item.label ? item.insertText : undefined,
                boost: 10,
              });
            }
          }
        } catch {
          // fallback to snippets seamlessly
        }
      }

      for (const sn of snippets) {
        if (!seen.has(sn.label)) {
          seen.add(sn.label);
          options.push(sn);
        }
      }
      if (options.length === 0) return null;
      return { from, options };
    });
  }

  if (sources.length === 0) return [];
  return [autocompletion({ override: sources })];
}

// =========================================================================
// 11. Lightweight Bracket Pair Colorization (cycling 3 depth colors)
// =========================================================================

const bracketDepthMarks = [
  Decoration.mark({ class: 'cm-bracket-d0' }),
  Decoration.mark({ class: 'cm-bracket-d1' }),
  Decoration.mark({ class: 'cm-bracket-d2' }),
];

function buildBracketPairColorization(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.compute(update.view);
        }
      }
      compute(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        let depth = 0;
        const maxLines = 1500;
        const doc = view.state.doc;
        const firstVisible = view.visibleRanges[0]?.from ?? 0;
        if (doc.lineAt(firstVisible).number <= maxLines) {
          const prefix = doc.sliceString(0, firstVisible);
          for (let i = 0; i < prefix.length; i++) {
            const c = prefix.charCodeAt(i);
            if (c === 40 || c === 91 || c === 123) depth++;
            else if (c === 41 || c === 93 || c === 125) depth = Math.max(0, depth - 1);
          }
        }
        for (const { from, to } of view.visibleRanges) {
          const text = doc.sliceString(from, to);
          let inStr: string | null = null;
          for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (inStr) {
              if (ch === '\\') { i++; continue; }
              if (ch === inStr) inStr = null;
              continue;
            }
            if (ch === '"' || ch === "'" || ch === '`') {
              inStr = ch;
              continue;
            }
            if (ch === '/' && text[i + 1] === '/') {
              const nl = text.indexOf('\n', i);
              if (nl === -1) break;
              i = nl;
              continue;
            }
            if (ch === '(' || ch === '[' || ch === '{') {
              builder.add(from + i, from + i + 1, bracketDepthMarks[depth % 3]);
              depth++;
            } else if (ch === ')' || ch === ']' || ch === '}') {
              depth = Math.max(0, depth - 1);
              builder.add(from + i, from + i + 1, bracketDepthMarks[depth % 3]);
            }
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );
}

export const setGitGutterEffect = StateEffect.define<GitGutterChange[]>();

class GitGutterMarker extends GutterMarker {
  constructor(readonly kind: 'add' | 'mod' | 'del') {
    super();
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = `cm-git-bar cm-git-${this.kind}`;
    return el;
  }
}

const ADD_MARKER = new GitGutterMarker('add');
const MOD_MARKER = new GitGutterMarker('mod');
const DEL_MARKER = new GitGutterMarker('del');

const gitGutterField = StateField.define<GitGutterChange[]>({
  create: () => [],
  update(val, tr) {
    for (const e of tr.effects) {
      if (e.is(setGitGutterEffect)) return e.value;
    }
    return val;
  },
});

export function buildGitGutter(): Extension {
  return [
    gitGutterField,
    gutter({
      class: 'cm-git-gutter',
      lineMarker(view, line) {
        const list = view.state.field(gitGutterField, false);
        if (!list?.length) return null;
        const ln = view.state.doc.lineAt(line.from).number;
        for (const c of list) {
          if (ln >= c.startLine && ln <= c.endLine) {
            return c.kind === 'add' ? ADD_MARKER : c.kind === 'mod' ? MOD_MARKER : DEL_MARKER;
          }
        }
        return null;
      },
      initialSpacer: () => ADD_MARKER,
    }),
  ];
}

export interface GlobalSearchHighlightSpec {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  activeLine: number;
  activeColumn: number;
  activeLength: number;
}

export const setGlobalSearchEffect = StateEffect.define<GlobalSearchHighlightSpec | null>();

const globalSearchMark = Decoration.mark({ class: 'cm-global-search-match' });
const globalSearchCurrentMark = Decoration.mark({ class: 'cm-global-search-current' });

export function compileGlobalSearchRegex(spec: {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}): RegExp | null {
  if (!spec.query) return null;
  try {
    const normalized = spec.regex ? spec.query : spec.query.replace(/\r\n?/g, '\n');
    let src = spec.regex
      ? normalized
      : normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\n/g, '\\r?\\n');
    if (spec.wholeWord) {
      const leftWord = spec.regex
        ? !/^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(normalized)
        : /^[A-Za-z0-9_]/.test(normalized);
      const rightWord = spec.regex
        ? !/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]$/.test(normalized)
        : /[A-Za-z0-9_]$/.test(normalized);
      src = `${leftWord ? '(?<![A-Za-z0-9_])' : ''}(?:${src})${rightWord ? '(?![A-Za-z0-9_])' : ''}`;
    }
    return new RegExp(src, spec.caseSensitive ? 'gu' : 'giu');
  } catch {
    return null;
  }
}

export function buildGlobalSearchHighlight(): Extension {
  return StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decos, tr) {
      if (tr.docChanged) decos = decos.map(tr.changes);
      for (const e of tr.effects) {
        if (e.is(setGlobalSearchEffect)) {
          const spec = e.value;
          if (!spec || !spec.query) return Decoration.none;
          const re = compileGlobalSearchRegex(spec);
          if (!re) return Decoration.none;
          const doc = tr.state.doc;
          const text = doc.toString();
          const activeLineObj =
            spec.activeLine >= 1 && spec.activeLine <= doc.lines ? doc.line(spec.activeLine) : null;
          const activeFrom = activeLineObj ? activeLineObj.from + Math.max(0, spec.activeColumn - 1) : -1;
          const activeTo = activeFrom >= 0 ? activeFrom + Math.max(1, spec.activeLength) : -1;

          const builder = new RangeSetBuilder<Decoration>();
          let m: RegExpExecArray | null;
          let count = 0;
          while ((m = re.exec(text)) !== null && count < 1500) {
            const from = m.index;
            const to = m.index + m[0].length;
            if (to <= from) {
              re.lastIndex = from + 1;
              continue;
            }
            const isCurrent = activeFrom >= 0 && Math.abs(from - activeFrom) <= 1 && Math.abs(to - activeTo) <= 2;
            builder.add(from, to, isCurrent ? globalSearchCurrentMark : globalSearchMark);
            count++;
          }
          return builder.finish();
        }
      }
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

// =========================================================================
// 12. Cmd-Hover Link Underline Highlight (Batch 4B)
// =========================================================================

export const setCmdLinkEffect = StateEffect.define<{ from: number; to: number } | null>();
const cmdLinkMark = Decoration.mark({ class: 'cm-cmd-link-underline' });

export function buildCmdLinkHighlight(): Extension {
  return StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decos, tr) {
      if (tr.docChanged) return Decoration.none;
      for (const e of tr.effects) {
        if (e.is(setCmdLinkEffect)) {
          if (!e.value || e.value.from >= e.value.to) return Decoration.none;
          const builder = new RangeSetBuilder<Decoration>();
          builder.add(e.value.from, e.value.to, cmdLinkMark);
          return builder.finish();
        }
      }
      return decos;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

// =========================================================================
// 13. Auto-Surround Selection (Batch 4B)
// =========================================================================

export const SURROUND_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  '`': '`',
  '(': ')',
  '[': ']',
  '{': '}',
};

/** Pure helper for Auto-Surround (multi-cursor safe, IME guarded by caller) */
export function computeAutoSurround(
  docText: string,
  ranges: ReadonlyArray<{ from: number; to: number }>,
  openChar: string,
): { text: string; ranges: Array<{ from: number; to: number }> } | null {
  const close = SURROUND_PAIRS[openChar];
  if (!close || !ranges.some((r) => r.to > r.from)) return null;
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  let out = '';
  let last = 0;
  let delta = 0;
  const nextRanges: Array<{ from: number; to: number }> = [];
  for (const r of sorted) {
    out += docText.slice(last, r.from);
    if (r.to === r.from) {
      out += openChar;
      const pos = r.from + delta + 1;
      nextRanges.push({ from: pos, to: pos });
      delta += 1;
    } else {
      const sel = docText.slice(r.from, r.to);
      out += `${openChar}${sel}${close}`;
      nextRanges.push({ from: r.from + delta + 1, to: r.to + delta + 1 });
      delta += 2;
    }
    last = r.to;
  }
  out += docText.slice(last);
  return { text: out, ranges: nextRanges };
}

function buildAutoSurround(): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (view.composing) return false;
    const close = SURROUND_PAIRS[text];
    if (!close || from === to) return false;
    const ranges = view.state.selection.ranges;
    if (!ranges.some((r) => !r.empty)) return false;
    const tr = view.state.changeByRange((range) => {
      if (range.empty) {
        return {
          changes: { from: range.from, to: range.to, insert: text },
          range: EditorSelection.cursor(range.from + 1),
        };
      }
      const selected = view.state.sliceDoc(range.from, range.to);
      return {
        changes: { from: range.from, to: range.to, insert: `${text}${selected}${close}` },
        range: EditorSelection.range(range.from + 1, range.to + 1),
      };
    });
    view.dispatch(tr);
    return true;
  });
}

// =========================================================================
// 14. Multi-Cursor, Matching Bracket Jump & Smart Expand/Shrink Selection
// =========================================================================

/** Pure helper for vertical multi-cursor addition (⌥⌘↑ / ⌥⌘↓) */
export function computeVerticalCursors(
  lines: ReadonlyArray<{ from: number; to: number }>,
  cursors: ReadonlyArray<{ line: number; col: number }>,
  dir: -1 | 1,
): Array<{ line: number; col: number }> {
  const next = [...cursors];
  const existing = new Set(next.map((c) => `${c.line}:${c.col}`));
  for (const c of cursors) {
    const targetLine = c.line + dir;
    if (targetLine < 1 || targetLine > lines.length) continue;
    const targetLen = lines[targetLine - 1].to - lines[targetLine - 1].from;
    const col = Math.min(targetLen, c.col);
    const key = `${targetLine}:${col}`;
    if (!existing.has(key)) {
      existing.add(key);
      next.push({ line: targetLine, col });
    }
  }
  return next;
}

function addCursorVertical(view: EditorView, dir: -1 | 1): boolean {
  const { doc, selection } = view.state;
  const nextRanges = [...selection.ranges];
  const existing = new Set(nextRanges.map((r) => `${r.from}:${r.to}`));
  for (const r of selection.ranges) {
    const line = doc.lineAt(r.head);
    const targetLineNum = line.number + dir;
    if (targetLineNum < 1 || targetLineNum > doc.lines) continue;
    const col = r.head - line.from;
    const targetLine = doc.line(targetLineNum);
    const pos = Math.min(targetLine.to, targetLine.from + col);
    const key = `${pos}:${pos}`;
    if (!existing.has(key)) {
      existing.add(key);
      nextRanges.push(EditorSelection.cursor(pos));
    }
  }
  if (nextRanges.length === selection.ranges.length) return false;
  view.dispatch({ selection: EditorSelection.create(nextRanges, nextRanges.length - 1), scrollIntoView: true });
  return true;
}

function addCursorsToLineEnds(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const r = selection.main;
  if (r.empty) return false;
  const startLine = doc.lineAt(r.from).number;
  const endLine = doc.lineAt(r.to).number;
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    ranges.push(EditorSelection.cursor(doc.line(ln).to));
  }
  view.dispatch({ selection: EditorSelection.create(ranges, ranges.length - 1) });
  return true;
}

const OPEN_TO_CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSE_TO_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** Pure helper for matching bracket jump (⌘⇧\) */
export function findMatchingBracketPos(text: string, head: number): number | null {
  let pos = head;
  let ch = text[pos];
  if (!OPEN_TO_CLOSE[ch] && !CLOSE_TO_OPEN[ch] && pos > 0) {
    pos = head - 1;
    ch = text[pos];
  }
  if (OPEN_TO_CLOSE[ch]) {
    const target = OPEN_TO_CLOSE[ch];
    let depth = 0;
    for (let i = pos; i < text.length; i++) {
      if (text[i] === ch) depth++;
      else if (text[i] === target) {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
  } else if (CLOSE_TO_OPEN[ch]) {
    const target = CLOSE_TO_OPEN[ch];
    let depth = 0;
    for (let i = pos; i >= 0; i--) {
      if (text[i] === ch) depth++;
      else if (text[i] === target) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return null;
}

export function jumpToMatchingBracket(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const targetPos = findMatchingBracketPos(doc.toString(), selection.main.head);
  if (targetPos === null) return false;
  view.dispatch({ selection: EditorSelection.cursor(targetPos), scrollIntoView: true });
  return true;
}

export { selectSelectionMatches, toggleComment };

const expandHistoryMap = new WeakMap<EditorView, Array<{ from: number; to: number }>>();

export function smartExpandSelection(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const main = selection.main;
  const text = doc.toString();
  const history = expandHistoryMap.get(view) || [];
  const pushAndApply = (from: number, to: number) => {
    if (from === main.from && to === main.to) return false;
    history.push({ from: main.from, to: main.to });
    if (history.length > 24) history.shift();
    expandHistoryMap.set(view, history);
    view.dispatch({ selection: EditorSelection.range(from, to), scrollIntoView: true });
    return true;
  };

  if (main.empty) {
    const word = view.state.wordAt(main.head);
    if (word && word.from < word.to) return pushAndApply(word.from, word.to);
  }

  let extFrom = main.from;
  let extTo = main.to;
  while (extFrom > 0 && /[\w$.-]/.test(text[extFrom - 1])) extFrom--;
  while (extTo < text.length && /[\w$.-]/.test(text[extTo])) extTo++;
  if (extFrom < main.from || extTo > main.to) {
    return pushAndApply(extFrom, extTo);
  }

  const pairs: Array<[string, string]> = [['(', ')'], ['[', ']'], ['{', '}'], ['"', '"'], ["'", "'"], ['`', '`']];
  let best: { innerFrom: number; innerTo: number; outerFrom: number; outerTo: number } | null = null;
  for (const [open, close] of pairs) {
    let l = -1;
    let depth = 0;
    for (let i = main.from - 1; i >= Math.max(0, main.from - 4000); i--) {
      const c = text[i];
      if (open === close) {
        if (c === open && text[i - 1] !== '\\') { l = i; break; }
      } else {
        if (c === close) depth++;
        else if (c === open) {
          if (depth === 0) { l = i; break; }
          depth--;
        }
      }
    }
    if (l === -1) continue;
    let r = -1;
    depth = 0;
    for (let i = main.to; i < Math.min(text.length, main.to + 4000); i++) {
      const c = text[i];
      if (open === close) {
        if (c === close && text[i - 1] !== '\\') { r = i; break; }
      } else {
        if (c === open) depth++;
        else if (c === close) {
          if (depth === 0) { r = i; break; }
          depth--;
        }
      }
    }
    if (r === -1) continue;
    const candidate = { innerFrom: l + 1, innerTo: r, outerFrom: l, outerTo: r + 1 };
    if (!best || (candidate.outerTo - candidate.outerFrom) < (best.outerTo - best.outerFrom)) {
      best = candidate;
    }
  }
  if (best) {
    if (main.from > best.innerFrom || main.to < best.innerTo) {
      return pushAndApply(best.innerFrom, best.innerTo);
    }
    if (main.from > best.outerFrom || main.to < best.outerTo) {
      return pushAndApply(best.outerFrom, best.outerTo);
    }
  }

  const lineFrom = doc.lineAt(main.from).from;
  const lineTo = doc.lineAt(main.to).to;
  if (main.from > lineFrom || main.to < lineTo) {
    return pushAndApply(lineFrom, lineTo);
  }

  if (main.from > 0 || main.to < doc.length) {
    return pushAndApply(0, doc.length);
  }
  return false;
}

export function smartShrinkSelection(view: EditorView): boolean {
  const history = expandHistoryMap.get(view);
  if (!history || history.length === 0) return false;
  const prev = history.pop()!;
  view.dispatch({ selection: EditorSelection.range(prev.from, prev.to), scrollIntoView: true });
  return true;
}

// =========================================================================
// 15. TODO / FIXME / HACK / NOTE Highlight (skipped in largeFileMode)
// =========================================================================

const todoMarks: Record<string, Decoration> = {
  TODO: Decoration.mark({ class: 'cm-todo-tag cm-todo-todo' }),
  FIXME: Decoration.mark({ class: 'cm-todo-tag cm-todo-fixme' }),
  HACK: Decoration.mark({ class: 'cm-todo-tag cm-todo-hack' }),
  NOTE: Decoration.mark({ class: 'cm-todo-tag cm-todo-note' }),
};

function buildTodoHighlight(): Extension {
  const re = /\b(TODO|FIXME|HACK|NOTE)\b/g;
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.compute(update.view);
        }
      }
      compute(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        for (const { from, to } of view.visibleRanges) {
          const text = view.state.doc.sliceString(from, to);
          re.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(text)) !== null) {
            const mark = todoMarks[m[1]];
            if (mark) builder.add(from + m.index, from + m.index + m[0].length, mark);
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );
}

// =========================================================================
// 16. Text Transforms & Fold Helpers (Batch 4B)
// =========================================================================

export function transformSelectionCase(view: EditorView, mode: 'upper' | 'lower' | 'camelSnake'): boolean {
  const tr = view.state.changeByRange((range) => {
    let from = range.from;
    let to = range.to;
    if (range.empty) {
      const word = view.state.wordAt(range.head);
      if (!word) return { range };
      from = word.from;
      to = word.to;
    }
    const raw = view.state.sliceDoc(from, to);
    let next = raw;
    if (mode === 'upper') next = raw.toUpperCase();
    else if (mode === 'lower') next = raw.toLowerCase();
    else {
      if (raw.includes('_')) {
        next = raw.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
      } else {
        next = raw.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      }
    }
    return {
      changes: { from, to, insert: next },
      range: EditorSelection.range(from, from + next.length),
    };
  });
  view.dispatch(tr);
  return true;
}

export function sortSelectedLines(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const main = selection.main;
  const startLine = main.empty ? 1 : doc.lineAt(main.from).number;
  const endLine = main.empty ? doc.lines : doc.lineAt(main.to).number;
  const lines: string[] = [];
  for (let ln = startLine; ln <= endLine; ln++) lines.push(doc.line(ln).text);
  lines.sort((a, b) => a.localeCompare(b));
  const from = doc.line(startLine).from;
  const to = doc.line(endLine).to;
  view.dispatch({ changes: { from, to, insert: lines.join('\n') } });
  return true;
}

export function sortSelectedLinesDesc(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const main = selection.main;
  const startLine = main.empty ? 1 : doc.lineAt(main.from).number;
  const endLine = main.empty ? doc.lines : doc.lineAt(main.to).number;
  const lines: string[] = [];
  for (let ln = startLine; ln <= endLine; ln++) lines.push(doc.line(ln).text);
  lines.sort((a, b) => b.localeCompare(a));
  const from = doc.line(startLine).from;
  const to = doc.line(endLine).to;
  view.dispatch({ changes: { from, to, insert: lines.join('\n') } });
  return true;
}

const wsSelSpaceMark = Decoration.mark({ class: 'cm-ws-sel-space' });
const wsSelTabMark = Decoration.mark({ class: 'cm-ws-sel-tab' });

function buildSelectionWhitespaceHighlight(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = this.compute(update.view);
        }
      }
      compute(view: EditorView): DecorationSet {
        const nonEmpty = view.state.selection.ranges.filter((r) => !r.empty);
        if (nonEmpty.length === 0) return Decoration.none;
        const builder = new RangeSetBuilder<Decoration>();
        const doc = view.state.doc;
        for (const vis of view.visibleRanges) {
          for (const sel of nonEmpty) {
            const from = Math.max(vis.from, sel.from);
            const to = Math.min(vis.to, sel.to);
            if (from >= to || to - from > 10000) continue;
            const text = doc.sliceString(from, to);
            for (let i = 0; i < text.length; i++) {
              const ch = text[i];
              if (ch === ' ') builder.add(from + i, from + i + 1, wsSelSpaceMark);
              else if (ch === '\t') builder.add(from + i, from + i + 1, wsSelTabMark);
            }
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );
}

export function buildWhitespaceExtension(enabled: boolean): Extension {
  return enabled ? [highlightTrailingWhitespace(), buildSelectionWhitespaceHighlight()] : [];
}

export function dedupSelectedLines(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const main = selection.main;
  const startLine = main.empty ? 1 : doc.lineAt(main.from).number;
  const endLine = main.empty ? doc.lines : doc.lineAt(main.to).number;
  const seen = new Set<string>();
  const unique: string[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    const text = doc.line(ln).text;
    if (!seen.has(text)) {
      seen.add(text);
      unique.push(text);
    }
  }
  const from = doc.line(startLine).from;
  const to = doc.line(endLine).to;
  view.dispatch({ changes: { from, to, insert: unique.join('\n') } });
  return true;
}

export function joinSelectedLines(view: EditorView): boolean {
  const { doc, selection } = view.state;
  const main = selection.main;
  const startLine = doc.lineAt(main.from).number;
  let endLine = doc.lineAt(main.to).number;
  if (endLine === startLine && startLine < doc.lines) endLine = startLine + 1;
  if (endLine <= startLine) return false;
  const parts: string[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    const txt = doc.line(ln).text;
    parts.push(ln === startLine ? txt.trimEnd() : txt.trim());
  }
  const joined = parts.filter((p, idx) => idx === 0 || p.length > 0).join(' ');
  const from = doc.line(startLine).from;
  const to = doc.line(endLine).to;
  view.dispatch({
    changes: { from, to, insert: joined },
    selection: EditorSelection.cursor(from + joined.length),
  });
  return true;
}

export function runFoldAll(view: EditorView): boolean {
  return foldAll(view);
}

export function runUnfoldAll(view: EditorView): boolean {
  return unfoldAll(view);
}

export function buildCursorExtras(params: {
  settings: EditorFeatureSettings;
  language: string;
  absPath?: string;
  repoRoot?: string;
  largeFileMode?: boolean;
  disableScrollPastEnd?: boolean;
}): Extension[] {
  const { settings, language, absPath, repoRoot, largeFileMode, disableScrollPastEnd } = params;
  const exts: Extension[] = [
    ...(disableScrollPastEnd ? [] : [scrollPastEnd()]),
    rectangularSelection(),
    crosshairCursor(),
    buildAutoSurround(),
    keymap.of([
      { key: 'Mod-d', run: selectNextOccurrence, preventDefault: true },
      { key: 'Mod-Shift-l', run: selectSelectionMatches, preventDefault: true },
      { key: 'Alt-Mod-ArrowUp', run: (v) => addCursorVertical(v, -1), preventDefault: true },
      { key: 'Alt-Mod-ArrowDown', run: (v) => addCursorVertical(v, 1), preventDefault: true },
      { key: 'Shift-Alt-i', run: addCursorsToLineEnds, preventDefault: true },
      { key: 'Mod-Shift-\\', run: jumpToMatchingBracket, preventDefault: true },
      { key: 'Ctrl-Shift-ArrowRight', run: smartExpandSelection, preventDefault: true },
      { key: 'Ctrl-Shift-ArrowLeft', run: smartShrinkSelection, preventDefault: true },
      { key: 'Ctrl-j', run: joinSelectedLines, preventDefault: true },
      { key: 'Mod-/', run: toggleComment },
      { key: 'Alt-ArrowUp', run: moveLineUp },
      { key: 'Alt-ArrowDown', run: moveLineDown },
      { key: 'Shift-Alt-ArrowUp', run: copyLineUp },
      { key: 'Shift-Alt-ArrowDown', run: copyLineDown },
      { key: 'Mod-Shift-k', run: deleteLine },
      ...foldKeymap,
    ]),
  ];

  if (!largeFileMode) {
    if (settings.indentRainbow || settings.indentGuides) {
      exts.push(buildIndentRainbowAndGuides(settings.tabSize, settings.indentRainbow, settings.indentGuides));
    }
    const isMarkup = ['vue', 'html', 'jsx', 'tsx'].includes(language);
    if (settings.highlightMatchingTag && isMarkup) {
      exts.push(buildMatchingTagHighlight());
    }
    if (settings.autoCloseTag && isMarkup) {
      exts.push(buildAutoCloseTag());
    }
    if (settings.autoRenameTag && isMarkup) {
      exts.push(buildAutoRenameTag());
    }
    if (language !== 'markdown' && language !== 'text') {
      exts.push(buildBracketPairColorization());
    }
    exts.push(buildTodoHighlight());
  }
  if (settings.templateStringConverter && ['vue', 'typescript', 'tsx', 'javascript', 'jsx'].includes(language)) {
    exts.push(buildTemplateStringConverter());
  }

  exts.push(...buildCompletions(settings, language, absPath, repoRoot));
  return exts;
}

// =========================================================================
// v2.0 Phase 1: Line Bookmarks, Inline Color Swatches & Local Find Highlights
// =========================================================================

export const toggleBookmarkEffect = StateEffect.define<number>();
export const clearBookmarksEffect = StateEffect.define<void>();

class BookmarkGutterMarker extends GutterMarker {
  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-bookmark-dot';
    el.title = '书签（点击或按 ⌥⌘K 取消）';
    return el;
  }
}

const bookmarkMarker = new BookmarkGutterMarker();

export const bookmarkField = StateField.define<Set<number>>({
  create: () => new Set<number>(),
  update(prev, tr) {
    let next = prev;
    if (tr.docChanged && prev.size > 0) {
      const remapped = new Set<number>();
      for (const ln of prev) {
        if (ln >= 1 && ln <= tr.startState.doc.lines) {
          const oldPos = tr.startState.doc.line(ln).from;
          const mappedPos = tr.changes.mapPos(oldPos, 1);
          remapped.add(tr.newDoc.lineAt(mappedPos).number);
        }
      }
      next = remapped;
    }
    for (const ef of tr.effects) {
      if (ef.is(clearBookmarksEffect)) {
        next = new Set<number>();
      } else if (ef.is(toggleBookmarkEffect)) {
        const copy = new Set(next);
        if (copy.has(ef.value)) copy.delete(ef.value);
        else if (ef.value >= 1 && ef.value <= tr.newDoc.lines) copy.add(ef.value);
        next = copy;
      }
    }
    return next;
  },
});

export function buildBookmarkExtension(onChange?: (lines: number[]) => void): Extension {
  return [
    bookmarkField,
    gutter({
      class: 'cm-bookmark-gutter',
      markers: (view) => {
        const marks = view.state.field(bookmarkField, false);
        const builder = new RangeSetBuilder<GutterMarker>();
        if (!marks || marks.size === 0) return builder.finish();
        const sorted = [...marks].sort((a, b) => a - b);
        for (const ln of sorted) {
          if (ln >= 1 && ln <= view.state.doc.lines) {
            builder.add(view.state.doc.line(ln).from, view.state.doc.line(ln).from, bookmarkMarker);
          }
        }
        return builder.finish();
      },
      domEventHandlers: {
        mousedown(view, line) {
          const ln = view.state.doc.lineAt(line.from).number;
          view.dispatch({ effects: toggleBookmarkEffect.of(ln) });
          const updated = getBookmarkedLines(view.state);
          onChange?.(updated);
          return true;
        },
      },
    }),
  ];
}

export function getBookmarkedLines(state: EditorState): number[] {
  const s = state.field(bookmarkField, false);
  return s ? [...s].sort((a, b) => a - b) : [];
}

export function toggleBookmarkAtLine(view: EditorView, lineNo?: number): number[] {
  const ln = lineNo ?? view.state.doc.lineAt(view.state.selection.main.head).number;
  view.dispatch({ effects: toggleBookmarkEffect.of(ln) });
  return getBookmarkedLines(view.state);
}

export function jumpBookmark(view: EditorView, dir: 1 | -1): number | null {
  const lines = getBookmarkedLines(view.state);
  if (lines.length === 0) return null;
  const cur = view.state.doc.lineAt(view.state.selection.main.head).number;
  let target: number;
  if (dir === 1) {
    target = lines.find((l) => l > cur) ?? lines[0];
  } else {
    target = [...lines].reverse().find((l) => l < cur) ?? lines[lines.length - 1];
  }
  const lineObj = view.state.doc.line(Math.min(target, view.state.doc.lines));
  view.dispatch({
    selection: EditorSelection.cursor(lineObj.from),
    effects: EditorView.scrollIntoView(lineObj.from, { y: 'center' }),
  });
  return target;
}

// --- Inline Color Swatch & Picker ---

const COLOR_REGEX =
  /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*[\d.]+%?)?\s*\)|hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*[\d.]+%?)?\s*\)/g;

export function normalizeColorToHex(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`.toLowerCase();
    }
    if (hex.length === 6 || hex.length === 8) {
      return `#${hex.slice(0, 6)}`.toLowerCase();
    }
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(s);
  if (rgb) {
    const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
    return `#${toHex(Number(rgb[1]))}${toHex(Number(rgb[2]))}${toHex(Number(rgb[3]))}`;
  }
  const hsl = /^hsla?\(\s*(\d{1,3})(?:deg)?\s*,\s*(\d{1,3})%\s*,\s*(\d{1,3})%/i.exec(s);
  if (hsl) {
    const h = (Number(hsl[1]) % 360) / 360;
    const sat = Math.max(0, Math.min(100, Number(hsl[2]))) / 100;
    const l = Math.max(0, Math.min(100, Number(hsl[3]))) / 100;
    const hue2rgb = (p: number, q: number, t: number) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
    const p = 2 * l - q;
    const toHex = (x: number) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0');
    return `#${toHex(hue2rgb(p, q, h + 1 / 3))}${toHex(hue2rgb(p, q, h))}${toHex(hue2rgb(p, q, h - 1 / 3))}`;
  }
  return '#4aa8ff';
}

export function formatPickedColor(originalRaw: string, newHex: string): string {
  const s = originalRaw.trim();
  const r = parseInt(newHex.slice(1, 3), 16);
  const g = parseInt(newHex.slice(3, 5), 16);
  const b = parseInt(newHex.slice(5, 7), 16);
  if (/^rgba\(/i.test(s)) {
    const alphaM = /,\s*([\d.]+%?)\s*\)$/.exec(s);
    const a = alphaM ? alphaM[1] : '1';
    return `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  if (/^rgb\(/i.test(s)) {
    return `rgb(${r}, ${g}, ${b})`;
  }
  if (s.startsWith('#') && s.length === 9) {
    return `${newHex}${s.slice(7)}`;
  }
  return newHex;
}

class ColorSwatchWidget extends WidgetType {
  constructor(
    private rawColor: string,
    private from: number,
    private to: number,
    private onPick: (info: { from: number; to: number; raw: string; hex: string; x: number; y: number }) => void,
  ) {
    super();
  }
  eq(other: ColorSwatchWidget): boolean {
    return this.rawColor === other.rawColor && this.from === other.from && this.to === other.to;
  }
  toDOM(): HTMLElement {
    const btn = document.createElement('span');
    btn.className = 'cm-color-swatch';
    btn.style.backgroundColor = this.rawColor;
    btn.title = `${this.rawColor}（点击调色）`;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = btn.getBoundingClientRect();
      this.onPick({
        from: this.from,
        to: this.to,
        raw: this.rawColor,
        hex: normalizeColorToHex(this.rawColor),
        x: rect.left,
        y: rect.bottom + 4,
      });
    });
    return btn;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

export function buildColorSwatchExtension(
  onPick: (info: { from: number; to: number; raw: string; hex: string; x: number; y: number }) => void,
): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.compute(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged) {
          this.decorations = this.compute(u.view);
        }
      }
      compute(view: EditorView): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        let count = 0;
        for (const { from, to } of view.visibleRanges) {
          if (count >= 120) break;
          const text = view.state.doc.sliceString(from, to);
          COLOR_REGEX.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = COLOR_REGEX.exec(text)) !== null) {
            if (count >= 120) break;
            const raw = m[0];
            const absFrom = from + m.index;
            const absTo = absFrom + raw.length;
            // Skip hex matches inside identifiers (e.g., foo#123456)
            if (raw.startsWith('#') && m.index > 0 && /[A-Za-z0-9_]/.test(text[m.index - 1])) continue;
            builder.add(
              absFrom,
              absFrom,
              Decoration.widget({ widget: new ColorSwatchWidget(raw, absFrom, absTo, onPick), side: -1 }),
            );
            count++;
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );
}

// --- Custom Local Find Bar Highlighting ---

export interface LocalFindRangesPayload {
  ranges: Array<{ from: number; to: number }>;
  activeIndex: number;
}

export const setLocalFindRangesEffect = StateEffect.define<LocalFindRangesPayload | null>();

const localFindMatchMark = Decoration.mark({ class: 'cm-local-find-match' });
const localFindActiveMark = Decoration.mark({ class: 'cm-local-find-active' });

export function buildLocalFindHighlight(): Extension {
  return StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decos, tr) {
      let next = decos.map(tr.changes);
      for (const ef of tr.effects) {
        if (ef.is(setLocalFindRangesEffect)) {
          const payload = ef.value;
          if (!payload || payload.ranges.length === 0) {
            next = Decoration.none;
          } else {
            const builder = new RangeSetBuilder<Decoration>();
            const maxLen = tr.newDoc.length;
            const capped = payload.ranges.slice(0, 2000);
            for (let i = 0; i < capped.length; i++) {
              const r = capped[i];
              const f = Math.max(0, Math.min(maxLen, r.from));
              const t = Math.max(f, Math.min(maxLen, r.to));
              if (t > f) {
                builder.add(f, t, i === payload.activeIndex ? localFindActiveMark : localFindMatchMark);
              }
            }
            next = builder.finish();
          }
        }
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

// =========================================================================
// v3 Module 3: In-Editor Inline AI Diff Review Hunks (Keep / Reject / Diff)
// =========================================================================

export interface AiInlineHunk {
  index: number;
  newStart: number;
  newLines: number;
  addedCount: number;
  deletedCount: number;
}

export const setAiHunksEffect = StateEffect.define<AiInlineHunk[]>();

class AiHunkActionWidget extends WidgetType {
  constructor(
    readonly hunk: AiInlineHunk,
    readonly onKeep: (hunkIndex: number) => void,
    readonly onReject: (hunkIndex: number) => void,
    readonly onOpenDiff: () => void,
  ) {
    super();
  }
  eq(other: AiHunkActionWidget) {
    return (
      other.hunk.index === this.hunk.index &&
      other.hunk.newStart === this.hunk.newStart &&
      other.hunk.addedCount === this.hunk.addedCount &&
      other.hunk.deletedCount === this.hunk.deletedCount
    );
  }
  toDOM() {
    const bar = document.createElement('div');
    bar.className = 'cm-ai-hunk-bar';

    const label = document.createElement('span');
    label.className = 'cm-ai-hunk-label';
    label.textContent = `AI 修改 +${this.hunk.addedCount} / -${this.hunk.deletedCount}`;
    bar.appendChild(label);

    const keepBtn = document.createElement('button');
    keepBtn.type = 'button';
    keepBtn.className = 'cm-ai-hunk-btn keep';
    keepBtn.textContent = 'Keep';
    keepBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onKeep(this.hunk.index);
    });
    bar.appendChild(keepBtn);

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'cm-ai-hunk-btn reject';
    rejectBtn.textContent = 'Reject';
    rejectBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onReject(this.hunk.index);
    });
    bar.appendChild(rejectBtn);

    const diffBtn = document.createElement('button');
    diffBtn.type = 'button';
    diffBtn.className = 'cm-ai-hunk-btn';
    diffBtn.textContent = 'Diff';
    diffBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onOpenDiff();
    });
    bar.appendChild(diffBtn);

    return bar;
  }
  ignoreEvent() {
    return true;
  }
}

const aiHunkLineDeco = Decoration.line({ class: 'cm-ai-hunk-line' });

export function buildAiInlineDiffExtension(callbacks: {
  onKeep: (hunkIndex: number) => void;
  onReject: (hunkIndex: number) => void;
  onOpenDiff: () => void;
}): Extension {
  const field = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      let next = tr.docChanged ? value.map(tr.changes) : value;
      for (const ef of tr.effects) {
        if (ef.is(setAiHunksEffect)) {
          const hunks = ef.value;
          if (!hunks || hunks.length === 0) {
            next = Decoration.none;
          } else {
            const builder = new RangeSetBuilder<Decoration>();
            const totalLines = tr.newDoc.lines;
            const sorted = [...hunks].sort((a, b) => a.newStart - b.newStart);
            for (const h of sorted) {
              const startLineNum = Math.max(1, Math.min(totalLines, h.newStart || 1));
              const startLine = tr.newDoc.line(startLineNum);
              builder.add(
                startLine.from,
                startLine.from,
                Decoration.widget({
                  widget: new AiHunkActionWidget(h, callbacks.onKeep, callbacks.onReject, callbacks.onOpenDiff),
                  block: true,
                  side: -1,
                }),
              );
              const spanCount = Math.max(1, h.newLines || 1);
              const endLineNum = Math.min(totalLines, startLineNum + spanCount - 1);
              for (let ln = startLineNum; ln <= endLineNum; ln++) {
                const lineObj = tr.newDoc.line(ln);
                builder.add(lineObj.from, lineObj.from, aiHunkLineDeco);
              }
            }
            next = builder.finish();
          }
        }
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  return field;
}

// =========================================================================
// v3.2: Inline Code Review Comment Line Highlighting (⌘⇧M)
// =========================================================================

export interface InlineCommentLineRange {
  startLine: number;
  endLine: number;
}

export const setInlineCommentLinesEffect = StateEffect.define<InlineCommentLineRange[]>();

const inlineCommentLineDeco = Decoration.line({ class: 'cm-inline-comment-line' });

export function buildInlineCommentsExtension(): Extension {
  return StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(decos, tr) {
      let next = tr.docChanged ? decos.map(tr.changes) : decos;
      for (const ef of tr.effects) {
        if (ef.is(setInlineCommentLinesEffect)) {
          const ranges = ef.value;
          if (!ranges || ranges.length === 0) {
            next = Decoration.none;
          } else {
            const totalLines = tr.newDoc.lines;
            const lineSet = new Set<number>();
            for (const r of ranges) {
              const s = Math.max(1, Math.min(totalLines, Math.floor(r.startLine)));
              const e = Math.max(s, Math.min(totalLines, Math.floor(r.endLine)));
              for (let ln = s; ln <= e; ln++) {
                lineSet.add(ln);
              }
            }
            const sortedLines = Array.from(lineSet).sort((a, b) => a - b);
            const builder = new RangeSetBuilder<Decoration>();
            for (const ln of sortedLines) {
              const lineObj = tr.newDoc.line(ln);
              builder.add(lineObj.from, lineObj.from, inlineCommentLineDeco);
            }
            next = builder.finish();
          }
        }
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}
