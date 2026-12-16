import { useEffect, useRef, useState } from 'react';

import { i18nService } from '@/services/i18n';

import { PreviewFrame } from './previewFrame';
import workerUrl from './previewFrame.worker?worker&url';

async function frameUrl() {
  const scope = new URL(PreviewFrame.Directory, new URL(workerUrl, location.href)).href;
  const registration = await navigator.serviceWorker.register(workerUrl, { scope, type: 'module' });
  if (!registration.active) {
    const worker = registration.installing ?? registration.waiting;
    if (!worker) throw new Error('Missing preview worker');
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (worker.state === 'activated') resolve();
        else if (worker.state === 'redundant') reject(new Error('Preview worker unavailable'));
        else return;
        worker.removeEventListener('statechange', check);
      };
      worker.addEventListener('statechange', check);
      check();
    });
  }
  return scope + PreviewFrame.Page;
}

interface Props {
  html: string;
  title: string;
  fallbackUrl: string;
}

export default function InteractivePreview({ html, title, fallbackUrl }: Props) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [fallback, setFallback] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let pending = true;
    const cleanup = () => {
      pending = false;
      window.removeEventListener('message', onMessage);
      window.clearTimeout(timeout);
    };
    const fail = () => {
      if (!pending) return;
      cleanup();
      setFallback(true);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== PreviewFrame.OpaqueOrigin
        || event.data !== PreviewFrame.Ready || !event.ports[0]) return;
      cleanup();
      event.ports[0].postMessage(html);
      event.ports[0].close();
      setReady(true);
    };
    const timeout = window.setTimeout(fail, PreviewFrame.Timeout);
    window.addEventListener('message', onMessage);
    void frameUrl().then(url => {
      if (pending && frame.current) frame.current.src = url;
    }).catch(fail);
    return cleanup;
  }, [html]);

  if (fallback) {
    return <div className="flex h-full flex-col">
      <p role="status" className="px-3 py-2 text-xs text-muted">{i18nService.t('webStaticPreview')}</p>
      <iframe sandbox="" src={fallbackUrl} title={title} className="min-h-0 w-full flex-1 border-0" />
    </div>;
  }
  return <div className="relative h-full w-full">
    {!ready && <div role="status" className="absolute inset-0 grid place-items-center bg-background text-sm text-muted">
      {i18nService.t('artifactDocumentLoading')}
    </div>}
    <iframe ref={frame} title={title} referrerPolicy="no-referrer" className="h-full w-full border-0" />
  </div>;
}
