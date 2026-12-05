'use client';

import { BaseBadge, ThemeSettingsSection } from '@ultrst-armada/floks/ui';
import AccountsTab from './tabs/accounts/page.js';

export default function SettingsPage({ activeWorkspaceName }: { activeWorkspaceName?: string }) {
  return (
    <section
      aria-label="Application settings"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 20,
        padding: 24,
        maxWidth: 840,
        margin: '0 auto',
        width: '100%',
        boxSizing: 'border-box',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          borderBottom: '1px solid var(--skipo-border-color, #333)',
          paddingBottom: 12,
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: 18, fontWeight: 900, textTransform: 'uppercase', color: 'var(--skipo-text)' }}>
            Settings
          </h1>
          <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--skipo-text-muted)' }}>
            Manage appearance themes and connected workspace storage accounts.
          </p>
        </div>
        {activeWorkspaceName && (
          <BaseBadge variant="neutral">Workspace: {activeWorkspaceName}</BaseBadge>
        )}
      </header>
      <ThemeSettingsSection />
      <AccountsTab />
    </section>
  );
}
