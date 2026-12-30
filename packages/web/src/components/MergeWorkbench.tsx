import { useEffect, useMemo, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import type { Locale } from '@shared/types';
import { ScaleIcon } from './Icons';

export type MergeSegment =
  | { kind: 'common'; text: string }
  | {
      kind: 'conflict';
      index: number;
      currentLabel: string;
      incomingLabel: string;
      currentText: string;
      incomingText: string;
      rawText: string;
    };

export type MergeChoice = 'unresolved' | 'current' | 'incoming' | 'both' | 'both-reverse';

export function parseConflictSegments(content: string): MergeSegment[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const segments: MergeSegment[] = [];
  let commonBuf: string[] = [];
  let conflictIdx = 0;

  const flushCommon = () => {
    if (commonBuf.length > 0) {
      segments.push({ kind: 'common', text: commonBuf.join('\n') });
      commonBuf = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const ln = lines[i];
    if (ln.startsWith('<<<<<<<')) {
      const startIdx = i;
      const currentLabel = ln.slice(7).trim() || 'Current (HEAD)';
      const curLines: string[] = [];
      const incLines: string[] = [];
      let state: 'cur' | 'base' | 'inc' = 'cur';
      let incomingLabel = 'Incoming';
      let closed = false;
      i++;
      while (i < lines.length) {
        const l = lines[i];
        if (l.startsWith('|||||||')) {
          state = 'base';
        } else if (l.startsWith('=======')) {
          state = 'inc';
        } else if (l.startsWith('>>>>>>>')) {
          incomingLabel = l.slice(7).trim() || 'Incoming';
          closed = true;
          break;
        } else if (state === 'cur') {
          curLines.push(l);
        } else if (state === 'inc') {
          incLines.push(l);
        }
        i++;
      }
      if (closed) {
        flushCommon();
        segments.push({
          kind: 'conflict',
          index: conflictIdx++,
          currentLabel,
          incomingLabel,
          currentText: curLines.join('\n'),
          incomingText: incLines.join('\n'),
          rawText: lines.slice(startIdx, i + 1).join('\n'),
        });
        i++;
        continue;
      }
      for (let k = startIdx; k < i; k++) commonBuf.push(lines[k]);
      continue;
    }
    commonBuf.push(ln);
    i++;
  }
  flushCommon();
  return segments;
}

export function assembleMergedContent(
  segments: MergeSegment[],
  choices: Record<number, MergeChoice>,
): string {
  return segments
    .map((seg) => {
      if (seg.kind === 'common') return seg.text;
      const c = choices[seg.index] || 'unresolved';
      if (c === 'current') return seg.currentText;
      if (c === 'incoming') return seg.incomingText;
      if (c === 'both') return [seg.currentText, seg.incomingText].filter(Boolean).join('\n');
      if (c === 'both-reverse') return [seg.incomingText, seg.currentText].filter(Boolean).join('\n');
      return seg.rawText;
    })
    .join('\n');
}

interface Props {
  locale: Locale;
  fileName: string;
  content: string;
  saving?: boolean;
  onSaveResolved: (mergedContent: string, alsoStage: boolean) => Promise<void>;
  onExit: () => void;
}

export function MergeWorkbench({
  locale,
  fileName,
  content,
  saving = false,
  onSaveResolved,
  onExit,
}: Props): JSX.Element {
  const zh = locale === 'zh-CN';
  const segments = useMemo(() => parseConflictSegments(content), [content]);
  const conflicts = useMemo(
    () => segments.filter((s): s is Extract<MergeSegment, { kind: 'conflict' }> => s.kind === 'conflict'),
    [segments],
  );
  const [choices, setChoices] = useState<Record<number, MergeChoice>>({});
  const [resultText, setResultText] = useState(content);
  const [manualEdited, setManualEdited] = useState(false);

  useEffect(() => {
    setChoices({});
    setResultText(content);
    setManualEdited(false);
  }, [content]);

  const applyChoice = (idx: number, choice: MergeChoice) => {
    const next = { ...choices, [idx]: choice };
    setChoices(next);
    setResultText(assembleMergedContent(segments, next));
    setManualEdited(false);
  };

  const applyAll = (choice: 'current' | 'incoming') => {
    const next: Record<number, MergeChoice> = {};
    for (const c of conflicts) next[c.index] = choice;
    setChoices(next);
    setResultText(assembleMergedContent(segments, next));
    setManualEdited(false);
  };

  const remainingMarkers = useMemo(() => {
    return (resultText.match(/^<<<<<<< /gm) || []).length;
  }, [resultText]);

  return (
    <div class="merge-wb-root">
      <div class="merge-wb-bar">
        <div class="merge-wb-title">
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}><ScaleIcon size={13} /> {zh ? '三栏合并工作台' : '3-Way Merge Workbench'} · {fileName}</strong>
          <span class={`merge-wb-badge ${remainingMarkers === 0 ? 'clean' : 'warn'}`}>
            {remainingMarkers === 0
              ? zh ? '✓ 所有冲突已解决' : '✓ All Resolved'
              : zh ? `剩余 ${remainingMarkers} 处冲突标记` : `${remainingMarkers} markers left`}
          </span>
          {manualEdited && <span class="kbd">{zh ? '已手动微调' : 'Edited'}</span>}
        </div>
        <div class="merge-wb-actions">
          <button type="button" class="btn-secondary" style={{ height: '23px', fontSize: '11px' }} onClick={() => applyAll('current')}>
            {zh ? '全部保留本地' : 'All Current'}
          </button>
          <button type="button" class="btn-secondary" style={{ height: '23px', fontSize: '11px' }} onClick={() => applyAll('incoming')}>
            {zh ? '全部采纳传入' : 'All Incoming'}
          </button>
          <button
            type="button"
            class="btn-primary"
            style={{ height: '23px', fontSize: '11px' }}
            disabled={saving || remainingMarkers > 0}
            data-tip={remainingMarkers > 0 ? (zh ? '请先解决全部冲突块' : 'Resolve all conflicts first') : (zh ? '写入合并结果并自动 git add 暂存' : 'Save & Stage')}
            onClick={() => void onSaveResolved(resultText, true)}
          >
            {saving ? (zh ? '保存中...' : 'Saving...') : (zh ? '✓ 保存并标记已解决' : '✓ Save & Mark Resolved')}
          </button>
          <button type="button" class="btn-secondary" style={{ height: '23px', fontSize: '11px' }} onClick={onExit}>
            {zh ? '返回双栏 Diff' : 'Back to Diff'}
          </button>
        </div>
      </div>

      <div class="merge-wb-blocks">
        {conflicts.length === 0 ? (
          <div class="merge-wb-empty">{zh ? '当前文件内容已无冲突标记，可直接点击上方保存。' : 'No conflict markers detected.'}</div>
        ) : (
          conflicts.map((blk) => {
            const curChoice = choices[blk.index] || 'unresolved';
            return (
              <div key={blk.index} class={`merge-wb-card ${curChoice !== 'unresolved' ? 'resolved' : ''}`}>
                <div class="merge-wb-card-head">
                  <span>{zh ? `冲突块 #${blk.index + 1}` : `Conflict #${blk.index + 1}`}</span>
                  <div class="merge-wb-choice-btns">
                    <button
                      type="button"
                      class={`merge-choice-btn ${curChoice === 'current' ? 'active' : ''}`}
                      onClick={() => applyChoice(blk.index, 'current')}
                    >
                      {zh ? '保留本地' : 'Current'}
                    </button>
                    <button
                      type="button"
                      class={`merge-choice-btn ${curChoice === 'incoming' ? 'active' : ''}`}
                      onClick={() => applyChoice(blk.index, 'incoming')}
                    >
                      {zh ? '采纳传入' : 'Incoming'}
                    </button>
                    <button
                      type="button"
                      class={`merge-choice-btn ${curChoice === 'both' ? 'active' : ''}`}
                      onClick={() => applyChoice(blk.index, 'both')}
                    >
                      {zh ? '两者都保留' : 'Both'}
                    </button>
                    <button
                      type="button"
                      class={`merge-choice-btn ${curChoice === 'both-reverse' ? 'active' : ''}`}
                      onClick={() => applyChoice(blk.index, 'both-reverse')}
                    >
                      {zh ? '传入在前' : 'Inc First'}
                    </button>
                  </div>
                </div>
                <div class="merge-wb-split">
                  <div class="merge-wb-col current">
                    <div class="merge-wb-col-head">LOCAL · {blk.currentLabel}</div>
                    <pre class="merge-wb-pre">{blk.currentText || '(空)'}</pre>
                  </div>
                  <div class="merge-wb-col incoming">
                    <div class="merge-wb-col-head">INCOMING · {blk.incomingLabel}</div>
                    <pre class="merge-wb-pre">{blk.incomingText || '(空)'}</pre>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div class="merge-wb-result">
        <div class="merge-wb-result-head">
          <span>{zh ? '合并结果 (Result · 可直接手动编辑最终代码)' : 'Merged Result (Editable)'}</span>
          <span>{resultText.split('\n').length} {zh ? '行' : 'lines'}</span>
        </div>
        <textarea
          class="merge-wb-textarea"
          spellcheck={false}
          value={resultText}
          onInput={(e) => {
            setResultText((e.target as HTMLTextAreaElement).value);
            setManualEdited(true);
          }}
        />
      </div>
    </div>
  );
}
