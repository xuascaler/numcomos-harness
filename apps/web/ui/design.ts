import { type Item, type Label, type Manifest, Palette, Slot, Tab, Widget, widgetLimit } from '../uiPlugins';

export function newWidget(type: Item['type'], label: Label, text: Label): Item {
  switch (type) {
    case Widget.open: return { type, label, slot: Slot.sidebar, target: Tab.files };
    case Widget.prompt: return { type, label, slot: Slot.composer, text };
    case Widget.note: return { type, label, slot: Slot.banner };
  }
}

export function withWidgets(manifest: Manifest, widgets: Item[]): Manifest {
  if (widgets.length > widgetLimit) return manifest;
  if (widgets.length) return { ...manifest, widgets };
  return { ...manifest, widgets: undefined, appearance: manifest.appearance ?? { palette: Palette.original } };
}

export function reorder(items: Item[], from: number, to: number) {
  if (from === to || !items[from] || !items[to] || !Number.isInteger(from) || !Number.isInteger(to)) return items;
  const next = items.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function translate(label: Label, locale: 'zh' | 'en', value: string) {
  return { ...(typeof label === 'string' ? { zh: label, en: label } : label), [locale]: value };
}
