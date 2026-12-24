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
import { RangeSetBuilder, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { EditorFeatureSettings, PathCompletionItem } from '@shared/types';
import { bridge } from '../api';

export function getLanguageExtension(language: string): Extension[] {
  switch (language) {
    case 'vue':
      return [vue()];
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

// 1. Indent Rainbow
function buildIndentRainbow(tabSize: number): Extension {
  const classes = ['cm-indent-r0', 'cm-indent-r1', 'cm-indent-r2', 'cm-indent-r3'];
  const step = Math.max(2, tabSize);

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
          let pos = from;
          while (pos <= to) {
            const line = view.state.doc.lineAt(pos);
            const match = line.text.match(/^[ \t]+/);
            if (match) {
              const ws = match[0];
              if (ws.includes('\t')) {
                for (let i = 0; i < ws.length; i++) {
                  builder.add(
                    line.from + i,
                    line.from + i + 1,
                    Decoration.mark({ class: classes[i % classes.length] }),
                  );
                }
              } else {
                const levels = Math.floor(ws.length / step);
                for (let lvl = 0; lvl < levels; lvl++) {
                  const s = line.from + lvl * step;
                  const e = s + step;
                  builder.add(s, e, Decoration.mark({ class: classes[lvl % classes.length] }));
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

// 2. Highlight Matching Tag (HTML / Vue / JSX)
const matchingTagMark = Decoration.mark({ class: 'cm-matching-tag-highlight' });

function buildMatchingTagHighlight(): Extension {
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
        const head = view.state.selection.main.head;
        const docText = view.state.doc.toString();
        if (docText.length > 120000) return Decoration.none;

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
  const windowStart = Math.max(0, pos - 200);
  const windowEnd = Math.min(text.length, pos + 200);
  const slice = text.slice(windowStart, windowEnd);
  const re = /<(\/?)([A-Za-z][A-Za-z0-9._:-]*)([^<>]*?)(\/?)>/g;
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
  const re = new RegExp(`<(\\/?)(${escaped})(?=[\\s/>])([^<>]*?)(\\/?)>`, 'g');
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

// 3. Auto Rename Tag
function buildAutoRenameTag(): Extension {
  let syncing = false;
  return EditorView.updateListener.of((update) => {
    if (syncing || !update.docChanged) return;
    const oldDoc = update.startState.doc.toString();
    if (oldDoc.length > 100000) return;

    let editedPos = -1;
    update.changes.iterChanges((fromA, toA) => {
      if (editedPos === -1 && toA - fromA <= 30) editedPos = fromA;
    });
    if (editedPos === -1) return;

    const oldToken = findTagAround(oldDoc, editedPos);
    if (!oldToken || oldToken.isClosing) return;
    if (editedPos < oldToken.nameFrom || editedPos > oldToken.nameTo) return;

    const oldPair = findMatchingTagPair(oldDoc, oldToken);
    if (!oldPair) return;

    const newPos = update.changes.mapPos(editedPos);
    const newDoc = update.state.doc.toString();
    const newToken = findTagAround(newDoc, newPos);
    if (!newToken || newToken.isClosing || newToken.name === oldToken.name) return;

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

// 4. Template String Converter: typing `${` inside `'...'` or `"..."` converts quotes to `` `...` ``
function buildTemplateStringConverter(): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (text !== '{' || from !== to || from === 0) return false;
    const line = view.state.doc.lineAt(from);
    const beforeCursor = line.text.slice(0, from - line.from);
    if (!beforeCursor.endsWith('$')) return false;

    const afterCursor = line.text.slice(from - line.from);
    // Find enclosing single or double quote on same line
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

// 5. Turbo Console Log helper
export function insertTurboConsoleLog(view: EditorView, language: string, fileName: string): void {
  const sel = view.state.selection.main;
  const line = view.state.doc.lineAt(sel.head);
  let varName = view.state.sliceDoc(sel.from, sel.to).trim();
  if (!varName) {
    const word = view.state.wordAt(sel.head);
    varName = word ? view.state.sliceDoc(word.from, word.to) : 'value';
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

// 6. Vue 3 & React & Python Snippets
const JS_REACT_VUE_SNIPPETS: Completion[] = [
  snippetCompletion(
    `<script setup lang="ts">\nimport { ref } from 'vue';\n\nconst \${1:count} = ref(\${2:0});\n</script>\n\n<template>\n  <div>\${3}</div>\n</template>\n\n<style scoped>\n</style>`,
    { label: 'vbase', detail: 'Vue 3 <script setup> SFC', type: 'keyword' },
  ),
  snippetCompletion(`const \${1:state} = ref<\${2:string}>(\${3:''});`, {
    label: 'vref',
    detail: 'Vue 3 ref()',
    type: 'keyword',
  }),
  snippetCompletion(`const \${1:derived} = computed(() => \${2});`, {
    label: 'vcomp',
    detail: 'Vue 3 computed()',
    type: 'keyword',
  }),
  snippetCompletion(`watch(\${1:source}, (val) => {\n  \${2}\n});`, {
    label: 'vwatch',
    detail: 'Vue 3 watch()',
    type: 'keyword',
  }),
  snippetCompletion(
    `export function \${1:Component}() {\n  return (\n    <div>\${2}</div>\n  );\n}`,
    { label: 'rfc', detail: 'React Function Component', type: 'keyword' },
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
  snippetCompletion(`console.log('\${1:label}:', \${2:value});`, {
    label: 'clg',
    detail: 'console.log()',
    type: 'keyword',
  }),
];

const PYTHON_SNIPPETS: Completion[] = [
  snippetCompletion(`def \${1:func_name}(\${2:args}) -> \${3:None}:\n    \${4:pass}`, {
    label: 'def',
    detail: 'Python function',
    type: 'keyword',
  }),
  snippetCompletion(`if __name__ == "__main__":\n    \${1:main()}`, {
    label: 'ifmain',
    detail: 'Python main entrypoint',
    type: 'keyword',
  }),
];

// 7. Path & @/ Alias Intellisense + Snippets unified autocompletion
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

  if (settings.codeSnippets) {
    const snippets =
      language === 'python'
        ? PYTHON_SNIPPETS
        : ['vue', 'typescript', 'tsx', 'javascript', 'jsx'].includes(language)
          ? JS_REACT_VUE_SNIPPETS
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

export function buildCursorExtras(params: {
  settings: EditorFeatureSettings;
  language: string;
  absPath?: string;
  repoRoot?: string;
}): Extension[] {
  const { settings, language, absPath, repoRoot } = params;
  const exts: Extension[] = [];

  if (settings.indentRainbow) {
    exts.push(buildIndentRainbow(settings.tabSize));
  }
  const isMarkup = ['vue', 'html', 'jsx', 'tsx'].includes(language);
  if (settings.highlightMatchingTag && isMarkup) {
    exts.push(buildMatchingTagHighlight());
  }
  if (settings.autoRenameTag && isMarkup) {
    exts.push(buildAutoRenameTag());
  }
  if (settings.templateStringConverter && ['vue', 'typescript', 'tsx', 'javascript', 'jsx'].includes(language)) {
    exts.push(buildTemplateStringConverter());
  }

  exts.push(...buildCompletions(settings, language, absPath, repoRoot));
  return exts;
}
