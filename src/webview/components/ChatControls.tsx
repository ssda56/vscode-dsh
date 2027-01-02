import type { ButtonHTMLAttributes } from 'react';
import type { Labels } from '../i18n';

const icons = {
  shield: 'M12 3 4 6v6c0 4 4 7 8 9 4-2 8-5 8-9V6zM9 12l2 2 4-4',
  files: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h5',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  stop: 'M6 6h12v12H6z',
  mark: 'M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3M8 9l3 3-3 3m5 0h3',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2',
  plus: 'M5 12h14M12 5v14',
  split: 'M3 4h18v16H3zM14 4v16',
  send: 'M12 20V4m-7 7 7-7 7 7',
  chat: 'M4 4h16v13H9l-5 4zM8 9h8M8 13h5',
  pin: 'M12 3l4 4-3 2-2 4-1 3-4-4 3-1 2-4zM8 15l-4 4',
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 5l4 4',
  close: 'M6 6l12 12M18 6 6 18',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4 4',
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={icons[name]} />
    </svg>
  );
}

export function IconButton({ icon, label, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: keyof typeof icons; label: string;
}) {
  return (
    <button type="button" className={`dsh-icon ${className}`} title={label} aria-label={label} {...props}>
      <Icon name={icon} />
    </button>
  );
}

export function ChatWelcome({ t, start }: { t: Labels; start?: (draft: string) => void }) {
  return <section className="dsh-welcome dsh-start">
    <div className="dsh-mark"><Icon name="mark" /></div>
    <h2>{t.welcomeTitle}</h2>
    {start && <>
      <p>{t.welcomeIntro}</p>
      <div className="dsh-starters">
        {([
          [t.exploreProject, t.exploreDraft, 'search'],
          [t.reviewProject, t.reviewDraft, 'files'],
          [t.debugProject, t.debugDraft, 'shield'],
        ] as const).map(
          ([name, draft, iconName]) => <button type="button" key={name} title={draft} onClick={() => start(draft)}>
            <span className="dsh-starter-icon"><Icon name={iconName} /></span>
            <span className="dsh-starter-label">{name}</span>
            <span className="dsh-starter-arrow"><Icon name="arrow" /></span>
          </button>,
        )}
      </div>
    </>}
  </section>;
}
