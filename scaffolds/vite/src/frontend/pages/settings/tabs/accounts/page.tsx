'use client';

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { BaseBadge, BaseButton, BaseCard } from '@ultrst-armada/floks/ui';
import { luthFetch } from '../../../../../libraries/client/luthAuthClient.js';

interface Connection {
  id: string;
  provider: string;
  label?: string;
  name?: string;
  enabled?: boolean;
}

export default function AccountsTab() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await luthFetch('/api/auth/storage/connections');
      const payload = await response.json();
      if (!response.ok || payload?.success === false) throw new Error(payload?.error || 'Could not read storage connections.');
      const records = Array.isArray(payload) ? payload : payload?.connections;
      if (!Array.isArray(records)) throw new Error('Kloks returned an invalid storage connection list.');
      setConnections(records.filter((v: any) => v && typeof v.id === 'string' && typeof v.provider === 'string'));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Storage connection retrieval failed.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  return (
    <BaseCard
      variant="surface"
      depth="sm"
      style={{
        padding: 16,
        border: '1px solid var(--skipo-border-color, #333)',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 13, fontWeight: 800, textTransform: 'uppercase', color: 'var(--skipo-text)' }}>
            Storage accounts
          </h2>
          <p style={{ margin: '4px 0 0', fontSize: 11, color: 'var(--skipo-text-muted)' }}>
            Connections are provided by Kloks. New connections can be authorized from the workspace creation dialog.
          </p>
        </div>
        <BaseButton type="button" size="sm" variant="secondary" label="Refresh connections" icon={<RefreshCw size={14} />} loading={loading} onClick={() => { void reload(); }} disabled={loading} />
      </div>
      {loading && <p role="status" style={{ margin: 0, fontSize: 11, color: 'var(--skipo-text-muted)' }}>Loading connections…</p>}
      {error && <p role="alert" style={{ margin: 0, fontSize: 11, color: 'var(--skipo-danger, #ef4444)' }}>{error}</p>}
      {!loading && !error && connections.length === 0 && (
        <p style={{ margin: 0, fontSize: 11, color: 'var(--skipo-text-muted)' }}>No storage connections configured.</p>
      )}
      {connections.length > 0 && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {connections.map((connection) => (
            <li
              key={connection.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '8px 10px',
                fontSize: 12,
                backgroundColor: 'var(--skipo-bg, #16181d)',
                border: '1px solid var(--skipo-border-color, #333)',
                borderRadius: 'var(--skipo-radius-sm, 6px)',
              }}
            >
              <span style={{ fontWeight: 600, color: 'var(--skipo-text)' }}>
                {connection.label || connection.name || connection.id}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <BaseBadge variant="neutral">{connection.provider}</BaseBadge>
                {connection.enabled === false && <BaseBadge variant="warning">disabled</BaseBadge>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </BaseCard>
  );
}
