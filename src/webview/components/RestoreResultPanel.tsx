import type { CheckpointRestoreResultView } from '../../shared/messages';
import type { Labels } from '../i18n';
import { restoreStatusText } from '../checkpoint';

/** Four-bucket restore result: never collapses partial/blocked into an all-success banner. */
export function RestoreResultPanel({ result, t }: { result: CheckpointRestoreResultView; t: Labels }) {
  const buckets: Array<{ key: 'restored' | 'failed' | 'skipped' | 'kept'; label: string }> = [
    { key: 'restored', label: t.cpBucketRestored },
    { key: 'failed', label: t.cpBucketFailed },
    { key: 'skipped', label: t.cpBucketSkipped },
    { key: 'kept', label: t.cpBucketKept },
  ];
  const statusTone = result.status === 'restored'
    ? 'text-vscode-success'
    : result.status === 'partially_restored' || result.status === 'nothing_to_restore'
      ? 'text-vscode-warning'
      : 'text-vscode-error';

  return (
    <section aria-label={t.cpResultTitle} className="min-w-0 space-y-2 rounded border border-vscode-border bg-vscode-editorBg p-2">
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <h4 className="text-xs font-semibold text-vscode-fg">{t.cpResultTitle}</h4>
        <span className="text-xs text-vscode-muted">{result.mode === 'file' ? t.cpRevertFile : t.cpRevertTurn}</span>
      </div>
      <p role="status" className={`break-words text-xs ${statusTone}`}>{restoreStatusText(result.status, t)}</p>
      <p className="text-xs text-vscode-fg">
        {buckets.map(b => `${b.label} ${result.counts[b.key]}`).join(' · ')}
      </p>
      {buckets.filter(b => result.buckets[b.key].length > 0).map(b => (
        <div key={b.key} className="min-w-0">
          <p className="text-xs font-semibold text-vscode-muted">{b.label} ({result.buckets[b.key].length})</p>
          <ul className="mt-0.5 space-y-1 text-xs">
            {result.buckets[b.key].map((item, index) => (
              <li key={`${item.fileId}-${index}`} className="min-w-0 break-words">
                <span className="break-all font-mono text-vscode-fg">{item.pathKey}</span>
                {item.code ? <span className="ml-1 text-vscode-muted">[{item.code}]</span> : null}
                <div className="break-words text-vscode-muted">{item.message}</div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
