import { useLayoutEffect, useRef } from 'react';

import type { EnterpriseHost } from '../../../apps/web/renderer';
import { enterprise } from './enterpriseHost';

// Keep the server plugins' stylesheet out of the desktop renderer and vice versa.
export function EnterpriseSlot({ name }: { name: Parameters<EnterpriseHost['slot']>[0] }) {
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = container.current;
    if (!element || !enterprise) return;
    const root = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
    enterprise.slot(name, root);
    return () => enterprise?.slot(name, null);
  }, [name]);
  return enterprise ? <div ref={container} className="w-full min-w-0" /> : null;
}
