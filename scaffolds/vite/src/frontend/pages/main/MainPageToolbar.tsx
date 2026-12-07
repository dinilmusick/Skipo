import type { ComponentProps } from 'react';
import { TopToolbar } from '@ultrst-armada/floks/ui';
import { LayoutGrid } from 'lucide-react';
import { mainPageTabs } from './tabRegistry.js';

/** All app-specific content is registered as an icon-only main-page tab with BottomStrip hover inspection. */
export function MainPageToolbar({ tabs = [], ...props }: ComponentProps<typeof TopToolbar>) {
  const iconTabs = [
    ...tabs.map((tab) => ({ ...tab, icon: tab.icon ?? <LayoutGrid size={14} />, hideLabel: true })),
    ...mainPageTabs.map(({ id, label }) => ({ id, label, icon: <LayoutGrid size={14} />, hideLabel: true })),
  ];
  return <TopToolbar {...props} tabs={iconTabs as ComponentProps<typeof TopToolbar>['tabs']} />;
}
