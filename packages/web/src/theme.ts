import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import type { SyntaxThemeId } from '@shared/types';

export interface SyntaxThemePalette {
  id: SyntaxThemeId;
  label: string;
  isDark: boolean;
  bg: string;
  fg: string;
  gutterFg: string;
  activeLine: string;
  selection: string;
  cursor: string;
  comment: string;
  keyword: string;
  string: string;
  number: string;
  func: string;
  type: string;
  tag: string;
  attr: string;
  prop: string;
  variable: string;
  param: string;
  operator: string;
  punctuation: string;
  invalid: string;
}

export const SYNTAX_THEMES: Record<SyntaxThemeId, SyntaxThemePalette> = {
  'github-dark-default': {
    id: 'github-dark-default',
    label: 'GitHub Dark Default (Cursor 默认)',
    isDark: true,
    bg: '#0d1117',
    fg: '#e6edf3',
    gutterFg: '#6e7681',
    activeLine: 'rgba(110, 118, 129, 0.10)',
    selection: 'rgba(56, 139, 253, 0.34)',
    cursor: '#58a6ff',
    comment: '#8b949e',
    keyword: '#ff7b72',
    string: '#a5d6ff',
    number: '#79c0ff',
    func: '#d2a8ff',
    type: '#ffa657',
    tag: '#7ee787',
    attr: '#79c0ff',
    prop: '#79c0ff',
    variable: '#e6edf3',
    param: '#ffa657',
    operator: '#ff7b72',
    punctuation: '#c9d1d9',
    invalid: '#ffa198',
  },
  'github-dark-dimmed': {
    id: 'github-dark-dimmed',
    label: 'GitHub Dark Dimmed',
    isDark: true,
    bg: '#22272e',
    fg: '#adbac7',
    gutterFg: '#636e7b',
    activeLine: 'rgba(99, 110, 123, 0.14)',
    selection: 'rgba(83, 155, 245, 0.3)',
    cursor: '#539bf5',
    comment: '#768390',
    keyword: '#f47067',
    string: '#96d0ff',
    number: '#6cb6ff',
    func: '#dcbdfb',
    type: '#f69d50',
    tag: '#8ddb8c',
    attr: '#6cb6ff',
    prop: '#6cb6ff',
    variable: '#adbac7',
    param: '#f69d50',
    operator: '#f47067',
    punctuation: '#adbac7',
    invalid: '#ff938a',
  },
  'github-light-default': {
    id: 'github-light-default',
    label: 'GitHub Light Default',
    isDark: false,
    bg: '#ffffff',
    fg: '#1f2328',
    gutterFg: '#8c959f',
    activeLine: 'rgba(9, 105, 218, 0.06)',
    selection: 'rgba(9, 105, 218, 0.22)',
    cursor: '#0969da',
    comment: '#6e7781',
    keyword: '#cf222e',
    string: '#0a3069',
    number: '#0550ae',
    func: '#8250df',
    type: '#953800',
    tag: '#116329',
    attr: '#0550ae',
    prop: '#0550ae',
    variable: '#1f2328',
    param: '#953800',
    operator: '#cf222e',
    punctuation: '#24292f',
    invalid: '#cf222e',
  },
  'one-dark-pro': {
    id: 'one-dark-pro',
    label: 'One Dark Pro',
    isDark: true,
    bg: '#282c34',
    fg: '#abb2bf',
    gutterFg: '#5c6370',
    activeLine: 'rgba(153, 187, 255, 0.06)',
    selection: 'rgba(62, 68, 81, 0.85)',
    cursor: '#528bff',
    comment: '#7f848e',
    keyword: '#c678dd',
    string: '#98c379',
    number: '#d19a66',
    func: '#61afef',
    type: '#e5c07b',
    tag: '#e06c75',
    attr: '#d19a66',
    prop: '#e06c75',
    variable: '#e06c75',
    param: '#d19a66',
    operator: '#56b6c2',
    punctuation: '#abb2bf',
    invalid: '#f44747',
  },
  'tokyo-night': {
    id: 'tokyo-night',
    label: 'Tokyo Night',
    isDark: true,
    bg: '#1a1b26',
    fg: '#c0caf5',
    gutterFg: '#565f89',
    activeLine: 'rgba(41, 46, 66, 0.6)',
    selection: 'rgba(51, 70, 124, 0.65)',
    cursor: '#c0caf5',
    comment: '#565f89',
    keyword: '#bb9af7',
    string: '#9ece6a',
    number: '#ff9e64',
    func: '#7aa2f7',
    type: '#2ac3de',
    tag: '#f7768e',
    attr: '#73daca',
    prop: '#73daca',
    variable: '#c0caf5',
    param: '#e0af68',
    operator: '#89ddff',
    punctuation: '#89ddff',
    invalid: '#db4b4b',
  },
  dracula: {
    id: 'dracula',
    label: 'Dracula',
    isDark: true,
    bg: '#282a36',
    fg: '#f8f8f2',
    gutterFg: '#6272a4',
    activeLine: 'rgba(68, 71, 90, 0.45)',
    selection: 'rgba(68, 71, 90, 0.85)',
    cursor: '#f8f8f2',
    comment: '#6272a4',
    keyword: '#ff79c6',
    string: '#f1fa8c',
    number: '#bd93f9',
    func: '#50fa7b',
    type: '#8be9fd',
    tag: '#ff79c6',
    attr: '#50fa7b',
    prop: '#8be9fd',
    variable: '#f8f8f2',
    param: '#ffb86c',
    operator: '#ff79c6',
    punctuation: '#f8f8f2',
    invalid: '#ff5555',
  },
  'monokai-pro': {
    id: 'monokai-pro',
    label: 'Monokai Pro',
    isDark: true,
    bg: '#2d2a2e',
    fg: '#fcfcfa',
    gutterFg: '#727072',
    activeLine: 'rgba(252, 252, 250, 0.05)',
    selection: 'rgba(252, 252, 250, 0.16)',
    cursor: '#fcfcfa',
    comment: '#727072',
    keyword: '#ff6188',
    string: '#ffd866',
    number: '#ab9df2',
    func: '#a9dc76',
    type: '#78dce8',
    tag: '#ff6188',
    attr: '#78dce8',
    prop: '#fcfcfa',
    variable: '#fcfcfa',
    param: '#fc9867',
    operator: '#ff6188',
    punctuation: '#939293',
    invalid: '#ff6188',
  },
  'solarized-light': {
    id: 'solarized-light',
    label: 'Solarized Light',
    isDark: false,
    bg: '#fdf6e3',
    fg: '#657b83',
    gutterFg: '#93a1a1',
    activeLine: 'rgba(238, 232, 213, 0.7)',
    selection: 'rgba(147, 161, 161, 0.25)',
    cursor: '#657b83',
    comment: '#93a1a1',
    keyword: '#859900',
    string: '#2aa198',
    number: '#d33682',
    func: '#268bd2',
    type: '#b58900',
    tag: '#268bd2',
    attr: '#93a1a1',
    prop: '#268bd2',
    variable: '#657b83',
    param: '#cb4b16',
    operator: '#859900',
    punctuation: '#657b83',
    invalid: '#dc322f',
  },
};

export const SYNTAX_THEME_LIST: SyntaxThemePalette[] = Object.values(SYNTAX_THEMES);

function buildHighlightStyle(p: SyntaxThemePalette): HighlightStyle {
  return HighlightStyle.define([
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: p.comment },
    {
      tag: [
        t.keyword,
        t.controlKeyword,
        t.operatorKeyword,
        t.definitionKeyword,
        t.moduleKeyword,
        t.modifier,
      ],
      color: p.keyword,
    },
    { tag: [t.string, t.special(t.string), t.regexp, t.attributeValue], color: p.string },
    {
      tag: [
        t.number,
        t.integer,
        t.float,
        t.bool,
        t.null,
        t.atom,
        t.constant(t.variableName),
        t.standard(t.variableName),
        t.self,
      ],
      color: p.number,
    },
    {
      tag: [
        t.function(t.variableName),
        t.function(t.propertyName),
        t.definition(t.function(t.variableName)),
        t.definition(t.function(t.propertyName)),
        t.macroName,
      ],
      color: p.func,
    },
    {
      tag: [
        t.className,
        t.typeName,
        t.definition(t.typeName),
        t.namespace,
        t.standard(t.typeName),
      ],
      color: p.type,
    },
    { tag: [t.tagName], color: p.tag },
    { tag: [t.attributeName], color: p.attr },
    { tag: [t.propertyName, t.definition(t.propertyName)], color: p.prop },
    { tag: [t.definition(t.variableName), t.local(t.variableName)], color: p.variable },
    { tag: [t.special(t.variableName)], color: p.attr },
    { tag: [t.variableName, t.labelName], color: p.variable },
    { tag: [t.operator, t.arithmeticOperator, t.logicOperator, t.compareOperator, t.definitionOperator, t.typeOperator], color: p.operator },
    { tag: [t.punctuation, t.bracket, t.angleBracket, t.separator, t.meta], color: p.punctuation },
    { tag: [t.heading, t.heading1, t.heading2, t.heading3], color: p.number, fontWeight: 'bold' },
    { tag: [t.emphasis], fontStyle: 'italic' },
    { tag: [t.strong], fontWeight: 'bold' },
    { tag: [t.link, t.url], color: p.string, textDecoration: 'underline' },
    { tag: [t.invalid], color: p.invalid, textDecoration: 'underline wavy' },
  ]);
}

export function createEditorTheme(
  syntaxThemeId: SyntaxThemeId,
  fallbackDark: boolean,
  fontSize: number,
): Extension[] {
  const palette =
    SYNTAX_THEMES[syntaxThemeId] ??
    (fallbackDark ? SYNTAX_THEMES['github-dark-default'] : SYNTAX_THEMES['github-light-default']);

  const base = EditorView.theme(
    {
      '&': {
        backgroundColor: palette.bg,
        color: palette.fg,
        fontSize: `${fontSize}px`,
        height: '100%',
        fontFamily: 'var(--font-mono)',
      },
      '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'var(--font-mono)',
        lineHeight: '1.58',
      },
      '.cm-content': {
        caretColor: palette.cursor,
        padding: '8px 0 36px',
      },
      '.cm-gutters': {
        backgroundColor: palette.bg,
        color: palette.gutterFg,
        borderRight: '1px solid var(--border-subtle)',
        userSelect: 'none',
      },
      '.cm-activeLine': {
        backgroundColor: palette.activeLine,
      },
      '.cm-activeLineGutter': {
        backgroundColor: palette.activeLine,
        color: palette.fg,
      },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
        backgroundColor: palette.selection,
      },
      '.cm-cursor': {
        borderLeftColor: palette.cursor,
        borderLeftWidth: '2px',
      },
      '.cm-matchingBracket': {
        backgroundColor: palette.isDark ? 'rgba(56, 189, 248, 0.25)' : 'rgba(9, 105, 218, 0.18)',
        outline: `1px solid ${palette.cursor}`,
      },
      '.cm-matching-tag-highlight': {
        backgroundColor: palette.isDark ? 'rgba(126, 231, 135, 0.18)' : 'rgba(17, 99, 41, 0.14)',
        borderBottom: `1px solid ${palette.tag}`,
      },
      '.cm-tooltip': {
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-primary)',
        color: 'var(--text-primary)',
        borderRadius: '8px',
        boxShadow: '0 10px 28px rgba(0,0,0,0.42)',
      },
      '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
        backgroundColor: 'var(--accent-soft)',
        color: 'var(--text-primary)',
      },
      '.cm-panels': {
        backgroundColor: 'var(--bg-secondary)',
        color: 'var(--text-primary)',
        borderColor: 'var(--border-primary)',
      },
      '.cm-searchMatch': {
        backgroundColor: palette.isDark ? 'rgba(250, 204, 21, 0.28)' : 'rgba(250, 204, 21, 0.45)',
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: palette.isDark ? 'rgba(251, 146, 60, 0.45)' : 'rgba(251, 146, 60, 0.55)',
      },
    },
    { dark: palette.isDark },
  );

  return [base, syntaxHighlighting(buildHighlightStyle(palette))];
}
