import type { CheckpointReviewView } from '../../shared/messages';
import type { Labels } from '../i18n';
import { excludeReasonText, formatBytes } from '../checkpoint';

export function ScopeDetails({ cp, t }: { cp: CheckpointReviewView; t: Labels }) {
  const scope = cp.scope;
  if (!scope) return null;
  const reasons = Object.entries(scope.excludedByReason)
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .sort(([ka, ca], [kb, cb]) => cb - ca || ka.localeCompare(kb));
  return (
    <details className="rounded border border-vscode-border p-1.5 text-xs">
      <summary className="cursor-pointer text-vscode-muted">
        {t.cpScopeSummary}: {t.cpProtectedFiles} {scope.protectedFileCount} · {t.cpExcludedFiles} {scope.excludedCount}
      </summary>
      <div className="mt-1.5 space-y-1 text-xs">
        <p className="text-vscode-muted">{t.cpMaxFileSize}: {formatBytes(scope.maxFileBytes)}</p>
        {reasons.length > 0 && (
          <ul className="space-y-0.5">
            {reasons.map(([reason, count]) => (
              <li key={reason} className="break-words text-vscode-muted">{excludeReasonText(reason, t)}: {count}</li>
            ))}
          </ul>
        )}
        <p className="break-words text-vscode-muted">{scope.scopeNote}</p>
      </div>
    </details>
  );
}
