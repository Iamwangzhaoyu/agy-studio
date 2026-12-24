import { useEffect } from 'preact/hooks';
import type { JSX } from 'preact';

export interface ConfirmDialogRequest {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  secondaryLabel?: string;
  secondaryDanger?: boolean;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  onSecondary?: () => void | Promise<void>;
}

interface Props {
  request: ConfirmDialogRequest | null;
  onClose: () => void;
}

/**
 * Custom in-app confirmation modal.
 * Replaces native `window.confirm()`, which is silently blocked and returns `false`
 * inside Antigravity's sandboxed MCP App iframe.
 */
export function ConfirmDialog({ request, onClose }: Props): JSX.Element | null {
  useEffect(() => {
    if (!request) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [request, onClose]);

  if (!request) return null;

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-box confirm-modal" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <span class={`confirm-dot ${request.danger ? 'danger' : 'info'}`} />
            {request.title}
          </span>
          <button class="icon-btn" onClick={onClose} data-tip="关闭 (Esc)">
            ×
          </button>
        </div>

        <div class="modal-body">
          <div style={{ lineHeight: 1.55, color: 'var(--text-primary)' }}>{request.message}</div>
          {request.detail && <div class="confirm-detail">{request.detail}</div>}
        </div>

        <div class="modal-footer">
          <button class="btn-secondary" onClick={onClose}>
            {request.cancelLabel || '取消'}
          </button>
          {request.secondaryLabel && request.onSecondary && (
            <button
              class={request.secondaryDanger ? 'btn-danger-solid' : 'btn-secondary'}
              onClick={() => {
                const fn = request.onSecondary!;
                onClose();
                void fn();
              }}
            >
              {request.secondaryLabel}
            </button>
          )}
          <button
            class={request.danger ? 'btn-danger-solid' : 'btn-primary'}
            autoFocus
            onClick={() => {
              const fn = request.onConfirm;
              onClose();
              void fn();
            }}
          >
            {request.confirmLabel || '确认'}
          </button>
        </div>
      </div>
    </div>
  );
}
