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
import { foldKeymap } from '@codemirror/language';
import { selectNextOccurrence } from '@codemirror/search';
import {
  crosshairCursor,
  Decoration,
  type DecorationSet,
  EditorView,
  gutter,
  GutterMarker,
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
  NpmDepItem,
  PathCompletionItem,
} from '@shared/types';
import { bridge } from '../api';
import { AGY_DRAG_MIME, isInternalDragActive } from '../components/FileTree';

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
      return [];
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
          const getIndentWidth = (text: string) => {
            const m = text.match(/^[ \t]+/);
            if (!m) return 0;
            let w = 0;
            for (const ch of m[0]) w += ch === '\t' ? step : 1;
            return w;
          };
          const curWidth = getIndentWidth(headLine.text);
          const curLevel = Math.floor(curWidth / step);
          if (curLevel > 0) {
            activeIndentLevel = curLevel - 1;
            const minWidth = curLevel * step;
            let start = headLine.number;
            let end = headLine.number;
            const maxScan = 120;
            for (let ln = headLine.number - 1; ln >= Math.max(1, headLine.number - maxScan); ln--) {
              const txt = view.state.doc.line(ln).text;
              if (txt.trim() === '' || getIndentWidth(txt) >= minWidth) start = ln;
              else break;
            }
            const totalLines = view.state.doc.lines;
            for (let ln = headLine.number + 1; ln <= Math.min(totalLines, headLine.number + maxScan); ln++) {
              const txt = view.state.doc.line(ln).text;
              if (txt.trim() === '' || getIndentWidth(txt) >= minWidth) end = ln;
              else break;
            }
            activeBlockStart = start;
            activeBlockEnd = end;
          }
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
  constructor(readonly text: string) {
    super();
  }
  eq(other: GitBlameWidget) {
    return other.text === this.text;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-git-blame-inline';
    span.textContent = this.text;
    return span;
  }
}

export function buildGitBlameExtension(): Extension {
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
          Decoration.widget({ widget: new GitBlameWidget(label), side: 1 }),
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
          const byLine = new Map<number, EditorDiagnostic>();
          for (const d of diags) {
            if (d.line < 1 || d.line > tr.state.doc.lines) continue;
            const prev = byLine.get(d.line);
            if (!prev || (prev.severity !== 'error' && d.severity === 'error')) {
              byLine.set(d.line, d);
            }
          }
          const sortedLines = [...byLine.entries()].sort((a, b) => a[0] - b[0]);
          const builder = new RangeSetBuilder<Decoration>();
          for (const [lineNum, diag] of sortedLines) {
            const line = tr.state.doc.line(lineNum);
            builder.add(
              line.from,
              line.from,
              Decoration.line({
                class: diag.severity === 'error' ? 'cm-errorlens-line-error' : 'cm-errorlens-line-warning',
              }),
            );
            builder.add(
              line.to,
              line.to,
              Decoration.widget({
                widget: new ErrorLensWidget(diag.severity, diag.message.slice(0, 120)),
                side: 1,
              }),
            );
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

  if (settings.codeSnippets) {
    const snippets =
      language === 'python'
        ? PYTHON_SNIPPETS
        : language === 'vue'
          ? [...VUE3_SNIPPETS, ...REACT_JS_SNIPPETS]
          : ['typescript', 'tsx', 'javascript', 'jsx'].includes(language)
            ? [...REACT_JS_SNIPPETS, ...VUE3_SNIPPETS]
            : [];
    if (snippets.length > 0) {
      sources.push((ctx) => {
        const word = ctx.matchBefore(/\w+/);
        if (!word || (word.from === word.to && !ctx.explicit)) return null;
        return { from: word.from, options: snippets };
      });
    }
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
    let src = spec.regex ? spec.query : spec.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (spec.wholeWord) src = `(?<![\\p{L}\\p{N}_$])(?:${src})(?![\\p{L}\\p{N}_$])`;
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

export function buildCursorExtras(params: {
  settings: EditorFeatureSettings;
  language: string;
  absPath?: string;
  repoRoot?: string;
  largeFileMode?: boolean;
}): Extension[] {
  const { settings, language, absPath, repoRoot, largeFileMode } = params;
  const exts: Extension[] = [
    scrollPastEnd(),
    rectangularSelection(),
    crosshairCursor(),
    keymap.of([
      { key: 'Mod-d', run: selectNextOccurrence, preventDefault: true },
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
  }
  if (settings.templateStringConverter && ['vue', 'typescript', 'tsx', 'javascript', 'jsx'].includes(language)) {
    exts.push(buildTemplateStringConverter());
  }

  exts.push(...buildCompletions(settings, language, absPath, repoRoot));
  return exts;
}
