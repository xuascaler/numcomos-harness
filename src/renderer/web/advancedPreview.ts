import { sniffImageMimeType } from '@shared/cowork/imageAttachments';
import DOMPurify from 'dompurify';

const BUDGET = 16 * 1024 * 1024;
const LIMIT = 64;
const INLINE = 'data:image/';
const POLICY = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">";

/** Only sibling assets below the document's own directory may be embedded. */
export function previewAssetPath(file: string, raw: string) {
  try {
    const path = decodeURIComponent(raw.trim().split(/[?#]/)[0]).replace(/^(?:\.\/)+/, '');
    if (!path || /[:\\\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) return;
    if (!/\.(?:png|jpe?g|webp|gif|bmp|css)$/i.test(path)) return;
    return file.slice(0, file.lastIndexOf('/') + 1) + path;
  } catch { return; }
}

function dataImage(bytes: Uint8Array) {
  const type = sniffImageMimeType(bytes);
  if (!type) return '';
  const chunks: string[] = [];
  for (let n = 0; n < bytes.length; n += 8192) chunks.push(String.fromCharCode(...bytes.subarray(n, n + 8192)));
  return 'data:' + type + ';base64,' + btoa(chunks.join(''));
}

/** Parsing a template leaves its contents inert. Never mount the source or
 * expose a raw HTML blob. CSP also blocks network URLs inside inline CSS. */
export async function previewHtml(html: string, file: string, read: (path: string) => Promise<Response>) {
  const template = document.createElement('template');
  template.innerHTML = html;
  let remaining = BUDGET;
  const assets = template.content.querySelectorAll('link[rel="stylesheet"][href],img[src]');
  for (const element of Array.from(assets).slice(0, LIMIT)) {
    const css = element.localName === 'link';
    const value = element.getAttribute(css ? 'href' : 'src') || '';
    if (!css && value.startsWith(INLINE) && /^data:image\/(png|jpeg|webp|gif|bmp);base64,/i.test(value)) continue;
    element.removeAttribute(css ? 'href' : 'src');
    const path = previewAssetPath(file, value);
    if (!path || css !== /\.css$/i.test(path) || remaining <= 0) continue;
    try {
      const response = await read(path);
      const bytes = new Uint8Array(await response.arrayBuffer());
      remaining -= bytes.length;
      if (remaining < 0) break;
      if (css) {
        const style = document.createElement('style');
        style.textContent = new TextDecoder().decode(bytes).replace(/</g, '\\3c ');
        element.replaceWith(style);
      } else {
        const image = dataImage(bytes);
        if (image) element.setAttribute('src', image);
      }
    } catch { /* Missing assets do not prevent the text from rendering. */ }
  }
  for (const element of Array.from(assets).slice(LIMIT)) element.remove();
  // Only file-backed HTML can opt into the isolated frame. The general
  // preview URL (including consumers other than HtmlRenderer) stays inert.
  const interactive = /\.html?$/i.test(file) && template.content.querySelector('script:not([src])');
  template.content.querySelectorAll('script[src], base, link, meta[http-equiv], iframe, object, embed')
    .forEach(node => node.remove());
  const content = template.innerHTML;
  return {
    html: sanitizePreview(content),
    interactiveHtml: interactive ? '<!doctype html>' + content : undefined,
  };
}

export function sanitizePreview(html: string) {
  const safe = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: true, USE_PROFILES: { html: true, svg: true },
    FORBID_TAGS: ['script', 'iframe', 'form', 'meta', 'link', 'base', 'object', 'embed', 'foreignObject', 'animate', 'set'],
    FORBID_ATTR: ['href', 'xlink:href', 'target', 'srcset', 'action', 'formaction', 'ping', 'srcdoc'],
  });
  return POLICY + safe;
}
