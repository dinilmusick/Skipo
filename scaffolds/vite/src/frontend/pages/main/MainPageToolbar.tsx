import type { ComponentProps } from 'react';
import { TopToolbar } from '@ultrst-armada/floks/ui';
import { LayoutGrid, Settings } from 'lucide-react';
import { mainPageTabs } from './tabRegistry.js';

export const SETTINGS_TAB_ID = 'skipo:settings';

/** All app-specific content is registered as an icon-only main-page tab with BottomStrip hover inspection. */
export function MainPageToolbar({
  tabs = [],
  includeSettings = true,
  ...props
}: ComponentProps<typeof TopToolbar> & { includeSettings?: boolean }) {
  const appTabs = [
    ...tabs.map((tab) => ({ ...tab, icon: tab.icon ?? <LayoutGrid size={14} />, hideLabel: true })),
    ...mainPageTabs.map(({ id, label }) => ({ id, label, icon: <LayoutGrid size={14} />, hideLabel: true })),
  ];
  const hasSettings = appTabs.some((tab) => tab.id === SETTINGS_TAB_ID);
  const iconTabs = includeSettings && !hasSettings
    ? [...appTabs, { id: SETTINGS_TAB_ID, label: 'Settings', icon: <Settings size={14} />, hideLabel: true }]
    : appTabs;
  return <TopToolbar {...props} tabs={iconTabs as ComponentProps<typeof TopToolbar>['tabs']} />;
}
