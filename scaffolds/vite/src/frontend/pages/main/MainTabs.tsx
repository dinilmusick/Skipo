import { useState, type ReactNode } from 'react';
import { mainPageTabs, MainTabContent, MainPageToolbar } from './tabRegistry.js';
import { SETTINGS_TAB_ID } from './MainPageToolbar.js';
import SettingsPage from '../settings/page.js';

export interface MainTabsProps {
  workspaceId?: string;
  activeWorkspaceName?: string;
  onSwitchWorkspace?: () => void;
  immersive?: boolean;
  toolbarActions?: ReactNode;
  overrideContent?: ReactNode;
  onSelectTab?: (tabId: string) => void;
}

/** App-specific UI exists exclusively inside registered main-page tab modules. */
export default function MainTabs({
  workspaceId = '',
  activeWorkspaceName,
  onSwitchWorkspace,
  immersive = false,
  toolbarActions,
  overrideContent,
  onSelectTab,
}: MainTabsProps = {}) {
  const [selected, select] = useState('');
  const activeTab = selected === SETTINGS_TAB_ID || mainPageTabs.some(tab => tab.id === selected)
    ? selected
    : (mainPageTabs[0]?.id ?? '');
  const handleSelect = (tabId: string) => {
    select(tabId);
    onSelectTab?.(tabId);
  };
  return <>
    {!immersive && (
      <MainPageToolbar
        activeTabId={overrideContent !== undefined ? undefined : activeTab}
        onSelectTab={handleSelect}
        actions={toolbarActions}
      />
    )}
    {overrideContent !== undefined
      ? overrideContent
      : activeTab === SETTINGS_TAB_ID
        ? <SettingsPage activeWorkspaceName={activeWorkspaceName} onSwitchWorkspace={onSwitchWorkspace} />
        : !activeTab
          ? <main data-skipo-empty-tabs="true">Use skipo add main tab "Name" to create an application tab.</main>
          : <MainTabContent id={activeTab} workspaceId={workspaceId} />}
  </>;
}
