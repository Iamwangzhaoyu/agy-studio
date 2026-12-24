import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const githubDarkHighlight = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment], color: '#8b949e', fontStyle: 'italic' },
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: '#ff7b72' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#a5d6ff' },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.variableName)], color: '#79c0ff' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], color: '#d2a8ff' },
  { tag: [t.className, t.typeName, t.definition(t.typeName), t.namespace], color: '#ffa657' },
  { tag: [t.tagName], color: '#7ee787' },
  { tag: [t.attributeName, t.propertyName], color: '#79c0ff' },
  { tag: [t.variableName], color: '#e6edf3' },
  { tag: [t.operator, t.punctuation, t.bracket], color: '#c9d1d9' },
  { tag: [t.heading], color: '#79c0ff', fontWeight: 'bold' },
  { tag: [t.link, t.url], color: '#a5d6ff', textDecoration: 'underline' },
  { tag: [t.invalid], color: '#ffa198', textDecoration: 'underline wavy' },
]);

const githubLightHighlight = HighlightStyle.define([
  { tag: [t.comment, t.lineComment, t.blockComment], color: '#6e7781', fontStyle: 'italic' },
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: '#cf222e' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#0a3069' },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.variableName)], color: '#0550ae' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], color: '#8250df' },
  { tag: [t.className, t.typeName, t.definition(t.typeName), t.namespace], color: '#953800' },
  { tag: [t.tagName], color: '#116329' },
  { tag: [t.attributeName, t.propertyName], color: '#0550ae' },
  { tag: [t.variableName], color: '#1f2328' },
  { tag: [t.operator, t.punctuation, t.bracket], color: '#24292f' },
  { tag: [t.heading], color: '#0550ae', fontWeight: 'bold' },
  { tag: [t.link, t.url], color: '#0969da', textDecoration: 'underline' },
  { tag: [t.invalid], color: '#cf222e', textDecoration: 'underline wavy' },
]);

export function createEditorTheme(isDark: boolean, fontSize: number): Extension[] {
  const base = EditorView.theme(
    {
      '&': {
        backgroundColor: 'var(--bg-editor)',
        color: 'var(--text-primary)',
        fontSize: `${fontSize}px`,
        height: '100%',
        fontFamily: 'var(--font-mono)',
      },
      '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'var(--font-mono)',
        lineHeight: '1.55',
      },
      '.cm-content': {
        caretColor: 'var(--accent)',
        padding: '6px 0 32px',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg-editor)',
        color: 'var(--text-muted)',
        borderRight: '1px solid var(--border-subtle)',
        userSelect: 'none',
      },
      '.cm-activeLine': {
        backgroundColor: isDark ? 'rgba(56, 139, 253, 0.08)' : 'rgba(9, 105, 218, 0.06)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: isDark ? 'rgba(56, 139, 253, 0.14)' : 'rgba(9, 105, 218, 0.1)',
        color: 'var(--text-primary)',
      },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': {
        backgroundColor: isDark ? 'rgba(56, 139, 253, 0.32)' : 'rgba(9, 105, 218, 0.22)',
      },
      '.cm-cursor': {
        borderLeftColor: 'var(--accent)',
        borderLeftWidth: '2px',
      },
      '.cm-matchingBracket': {
        backgroundColor: isDark ? 'rgba(56, 189, 248, 0.25)' : 'rgba(9, 105, 218, 0.18)',
        outline: `1px solid ${isDark ? '#38bdf8' : '#0969da'}`,
      },
      '.cm-matching-tag-highlight': {
        backgroundColor: isDark ? 'rgba(126, 231, 135, 0.18)' : 'rgba(17, 99, 41, 0.14)',
        borderBottom: `1px solid ${isDark ? '#7ee787' : '#116329'}`,
      },
      '.cm-tooltip': {
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border-primary)',
        color: 'var(--text-primary)',
        borderRadius: '6px',
        boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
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
        backgroundColor: isDark ? 'rgba(250, 204, 21, 0.28)' : 'rgba(250, 204, 21, 0.45)',
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: isDark ? 'rgba(251, 146, 60, 0.45)' : 'rgba(251, 146, 60, 0.55)',
      },
    },
    { dark: isDark },
  );

  return [base, syntaxHighlighting(isDark ? githubDarkHighlight : githubLightHighlight)];
}
