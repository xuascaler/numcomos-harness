export const PreviewFrame = {
  Directory: './lobster-preview/',
  Page: 'frame',
  Ready: 'lobster-preview-ready',
  OpaqueOrigin: 'null',
  Timeout: 5000,
} as const;

// A blob or srcDoc directly under the app inherits the app's script policy.
// Serve a fixed, opaque shell instead. Only its nested sandbox receives file
// contents. The shell's CSP also restricts navigations by that inner frame.
const shell = `<!doctype html>
<meta charset="utf-8">
<style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block;overflow:hidden}</style>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
<script>
  const channel = new MessageChannel();
  channel.port1.onmessage = ({data}) => {
    channel.port1.close();
    document.querySelector('iframe').srcdoc = data;
  };
  parent.postMessage('${PreviewFrame.Ready}', location.origin, [channel.port2]);
</script>`;

export function previewFrameResponse(request: Pick<Request, 'url' | 'destination' | 'method'>, scope: string) {
  if (request.destination !== 'iframe' || request.method !== 'GET' || request.url !== scope + PreviewFrame.Page) return;
  return new Response(shell, { headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  } });
}
