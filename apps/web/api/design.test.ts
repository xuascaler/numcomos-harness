import { expect, test } from 'vitest';

import { newWidget, reorder, translate, withWidgets } from '../ui/design';
import { type Manifest, Palette, Slot, Tab, validManifest, Widget, widgetLimit } from '../uiPlugins';

const manifest: Manifest = { apiVersion: 1, id: 'workbench', name: 'Desk', version: '1.0.0' };
const items = Object.values(Widget).map(type => newWidget(type, 'Label', 'Draft'));

test('visual widget edits preserve translations and create only valid declarative controls', () => {
  expect(translate('Hello', 'zh', '你好')).toEqual({ zh: '你好', en: 'Hello' });
  expect(translate({ zh: '字', en: 'Text' }, 'en', 'Word')).toEqual({ zh: '字', en: 'Word' });
  expect(items).toContainEqual({ type: Widget.prompt, slot: Slot.composer, label: 'Label', text: 'Draft' });
  expect(items).toContainEqual({ type: Widget.open, slot: Slot.sidebar, label: 'Label', target: Tab.files });
  expect(validManifest(withWidgets(manifest, items))).toBe(true);
  expect(withWidgets(manifest, Array(widgetLimit + 1).fill(items[0]))).toBe(manifest);
  const empty = withWidgets(withWidgets(manifest, items), []);
  expect(empty.appearance?.palette).toBe(Palette.original);
  expect(validManifest(empty)).toBe(true);
});

test('keyboard and drag reorder are immutable and ignore missing positions', () => {
  const moved = reorder(items, 0, 2);
  expect(moved).toEqual([items[1], items[2], items[0]]);
  expect(reorder(moved, 2, 0)).toEqual(items);
  expect(reorder(items, 0, -1)).toBe(items);
  expect(reorder(items, 3, 0)).toBe(items);
});
