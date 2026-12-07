'use client';

import { createElement, Suspense, useEffect, useState, type ComponentProps, type ComponentType } from 'react';
import { AppShell, BaseButton, BaseTooltip, BottomStrip, useBottomStrip, type WorkspaceRecord } from '@ultrst-armada/floks/ui';
import { Boxes, Maximize2, Minimize2, Network, Settings, LayoutGrid } from 'lucide-react';
import MainTabs from './MainTabs.js';
import SettingsPage from '../settings/page.js';
import { bindAuthorizedAgentChat, type AgentChatBinding, type ScopedAgentChatHost } from './agentChatHost.js';
import { bindAuthorizedGraph, type ScopedGraphHost } from './universalGraphHost.js';

function GlobalInspectionTextBridge() {
  const { setInspectionText } = useBottomStrip();
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const inspect = (target: EventTarget | null) => {
      if (!target || typeof (target as HTMLElement).closest !== 'function') return;
      const el = (target as HTMLElement).closest('[title], [data-tooltip], [data-skipo-tip], [data-label]') as HTMLElement | null;
      if (!el) return;
      const label = el.getAttribute('data-label');
      const description = el.getAttribute('data-description');
      const nativeTitle = el.getAttribute('title');
      const tip = el.getAttribute('data-skipo-tip') || el.getAttribute('data-tooltip') || nativeTitle;
      if (el.hasAttribute('title')) {
        if (nativeTitle && !el.hasAttribute('data-skipo-tip')) el.setAttribute('data-skipo-tip', nativeTitle);
        el.removeAttribute('title');
      }
      if (label || description) setInspectionText({ label: label || tip || undefined, description: description || undefined });
      else if (tip) setInspectionText(tip);
    };
    const clear = (target: EventTarget | null) => {
      if (!target || typeof (target as HTMLElement).closest !== 'function') return;
      if ((target as HTMLElement).closest('[data-skipo-tip], [data-tooltip], [data-label], [data-description]')) {
        setInspectionText(null);
      }
    };
    const onOver = (e: PointerEvent) => inspect(e.target);
    const onOut = (e: PointerEvent) => clear(e.target);
    const onFocus = (e: FocusEvent) => inspect(e.target);
    const onBlur = (e: FocusEvent) => clear(e.target);
    window.addEventListener('pointerover', onOver, true);
    window.addEventListener('pointerout', onOut, true);
    window.addEventListener('focus', onFocus, true);
    window.addEventListener('blur', onBlur, true);
    return () => {
      window.removeEventListener('pointerover', onOver, true);
      window.removeEventListener('pointerout', onOut, true);
      window.removeEventListener('focus', onFocus, true);
      window.removeEventListener('blur', onBlur, true);
    };
  }, [setInspectionText]);
  return null;
}

// The generated scaffold works with the pinned Floks layout type. The chat
// extension becomes active when the matching merged Floks release is installed.
// Casting does not make an old published AppShell implement the new runtime prop.
const UniversalAppShell = AppShell as ComponentType<ComponentProps<typeof AppShell> & {
  agentChat?: AgentChatBinding;
}>;

export interface MainPageProps {
  isGuest?: boolean;
  principalId?: string;
  activeWorkspace?: WorkspaceRecord | null;
  onSwitchWorkspace?: () => void;
  /** Authorized server-backed Luth/Kloks chat directory and invoker. */
  agentChat?: ScopedAgentChatHost;
  /** Floks remote graph with app-supplied Kloks-authorized runtime. */
  graph?: ScopedGraphHost;
}

/** Managed AppShell: opening a graph is navigation, never execution. */
export default function MainPage({isGuest, principalId, activeWorkspace, onSwitchWorkspace, agentChat, graph}: MainPageProps) {
  const [mode, setMode] = useState<'tabs' | 'graph' | 'settings'>('tabs');
  const [immersive, setImmersive] = useState(false);
  const context = {principalId, workspaceId: activeWorkspace?.id, isGuest};
  const authorizedChat = bindAuthorizedAgentChat(agentChat, context);
  const authorizedGraph = bindAuthorizedGraph(graph, context);
  const shownMode = mode === 'graph' && !authorizedGraph ? 'tabs' : mode;

  const header = immersive ? undefined : (
    <header style={{display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center', padding: '6px 12px', borderBottom: '1px solid var(--skipo-border-color, #333)'}}>
      {onSwitchWorkspace && (
        <BaseTooltip content={activeWorkspace ? `SWITCH WORKSPACE (${activeWorkspace.title})` : 'SWITCH WORKSPACE'}>
          <BaseButton type="button" size="sm" variant="ghost" aria-label="Switch workspace" onClick={onSwitchWorkspace} style={{ width: 28, height: 28, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
            <Boxes size={14} />
          </BaseButton>
        </BaseTooltip>
      )}
      {authorizedGraph && (
        <BaseTooltip content={shownMode === 'graph' ? 'BACK TO TABS' : 'OPEN GRAPH'}>
          <BaseButton type="button" size="sm" variant={shownMode === 'graph' ? 'accent' : 'ghost'} aria-label={shownMode === 'graph' ? 'Back to tabs' : 'Graph'} onClick={() => setMode(current => current === 'graph' ? 'tabs' : 'graph')} style={{ width: 28, height: 28, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
            {shownMode === 'graph' ? <LayoutGrid size={14} /> : <Network size={14} />}
          </BaseButton>
        </BaseTooltip>
      )}
      <BaseTooltip content={shownMode === 'settings' ? 'BACK TO WORKSPACE' : 'SETTINGS'}>
        <BaseButton type="button" size="sm" variant={shownMode === 'settings' ? 'accent' : 'ghost'} aria-label={shownMode === 'settings' ? 'Back to workspace' : 'Settings'} onClick={() => setMode(current => current === 'settings' ? 'tabs' : 'settings')} style={{ width: 28, height: 28, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
          <Settings size={14} />
        </BaseButton>
      </BaseTooltip>
      <BaseTooltip content="ENTER IMMERSIVE MODE">
        <BaseButton type="button" size="sm" variant="ghost" aria-label="Enter immersive mode" data-skipo-immersive-toggle="true" onClick={() => setImmersive(true)} style={{ width: 28, height: 28, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
          <Maximize2 size={14} />
        </BaseButton>
      </BaseTooltip>
    </header>
  );

  return (
    <UniversalAppShell
      data-skipo-main-page="true"
      data-immersive={immersive}
      header={header}
      footer={immersive ? undefined : <BottomStrip />}
      agentChat={authorizedChat}
    >
      <GlobalInspectionTextBridge />
      {immersive && (
        <div style={{ position: 'fixed', top: 12, right: 12, zIndex: 50 }}>
          <BaseTooltip content="EXIT IMMERSIVE MODE">
            <BaseButton type="button" size="sm" variant="secondary" aria-label="Exit immersive mode" data-skipo-immersive-toggle="true" onClick={() => setImmersive(false)} style={{ width: 28, height: 28, padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
              <Minimize2 size={14} />
            </BaseButton>
          </BaseTooltip>
        </div>
      )}
      {shownMode === 'settings'
        ? <SettingsPage activeWorkspaceName={activeWorkspace?.title || (isGuest ? 'Guest' : undefined)} />
        : shownMode === 'graph' && authorizedGraph
          ? <Suspense fallback={<p role="status">Loading authorized graph…</p>}>
              {createElement(authorizedGraph.GraphComponent, {
                key: authorizedGraph.scopeKey,
                scopeKey: authorizedGraph.scopeKey,
                workspaceId: activeWorkspace!.id,
                runtime: authorizedGraph.runtime,
                nodeDefinitions: authorizedGraph.nodeDefinitions ?? [],
              })}
            </Suspense>
          : <MainTabs />}
    </UniversalAppShell>
  );
}
