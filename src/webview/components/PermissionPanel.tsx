import type { SessionState } from '../../shared/messages';
import type { Labels } from '../i18n';

export function PermissionPanel({ state, t }: { state: SessionState; t: Labels }) {
  const pending = (state.approvals ?? []).filter(item => item.status === 'pending').length;
  return (
    <section className="dsh-permission-panel" role="dialog" aria-label={t.permissions}>
      <div className="dsh-permission-head"><strong>{t.permissions}</strong><span className="dsh-policy-badge">{t.permissionPolicy}</span></div>
      <p>{t.permissionPolicyNote}</p>
      <p role="status">{pending > 0 ? `${t.permissionPending}: ${pending}` : t.permissionNoPending}</p>
    </section>
  );
}
