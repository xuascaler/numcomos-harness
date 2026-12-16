/// <reference lib="webworker" />

import { previewFrameResponse } from './previewFrame';

const worker = self as unknown as ServiceWorkerGlobalScope;

// Scoped to the preview directory only. No file bytes, cache or app/API routing.
worker.addEventListener('install', event => event.waitUntil(worker.skipWaiting()));
worker.addEventListener('fetch', event => {
  const response = previewFrameResponse(event.request, worker.registration.scope);
  if (response) event.respondWith(response);
});
