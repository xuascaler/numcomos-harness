import { downloadBlob, errorMessage } from './files';

type Methods = Pick<Window['electron']['cowork'], 'captureImageChunk' | 'saveResultImage' | 'exportResultImage'>;
type Rect = Parameters<Methods['captureImageChunk']>[0]['rect'];
const PNG = 'image/png';
const PREFIX = 'data:image/png;base64,';

function captureRoot(rect: Rect) {
  const container = document.querySelector<HTMLElement>('.cowork-export-capturing');
  if (container) return container;
  let node = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  while (node && node !== document.documentElement) {
    const box = node.getBoundingClientRect();
    if (node instanceof HTMLElement && box.left <= rect.x + 1 && box.top <= rect.y + 1
      && box.right >= rect.x + rect.width - 1 && box.bottom >= rect.y + rect.height - 1) return node;
    node = node.parentElement;
  }
  throw new Error('Invalid export rectangle');
}

function pageCss() {
  const rules: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) {
        if (rule instanceof CSSImportRule || rule instanceof CSSFontFaceRule) continue;
        rules.push(rule.cssText);
      }
    } catch { /* Only local, accessible stylesheets participate. */ }
  }
  return rules.join('\n');
}

function inlineImages(root: HTMLElement, copy: HTMLElement) {
  const originals = root.querySelectorAll('img,canvas');
  copy.querySelectorAll('img,canvas').forEach((clone, index) => {
    const source = originals[index];
    const size = source.getBoundingClientRect();
    const replacement = document.createElement('img');
    replacement.style.cssText = clone.getAttribute('style') || '';
    replacement.className = clone.className;
    replacement.style.width = size.width + 'px';
    replacement.style.height = size.height + 'px';
    clone.replaceWith(replacement);
    if (!size.width || !size.height || size.bottom < 0 || size.top > window.innerHeight) return;
    try {
      if (source instanceof HTMLCanvasElement) replacement.src = source.toDataURL(PNG);
      if (source instanceof HTMLImageElement && source.complete && source.naturalWidth) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.min(Math.ceil(size.width * 2), source.naturalWidth);
        canvas.height = Math.min(Math.ceil(size.height * 2), source.naturalHeight);
        canvas.getContext('2d')?.drawImage(source, 0, 0, canvas.width, canvas.height);
        replacement.src = canvas.toDataURL(PNG);
      }
    } catch { /* A protected cross-origin image keeps its measured footprint. */ }
  });
}

/** The desktop renderer still scrolls, stitches and brands each export. Draw
 * only the requested conversation viewport, without capturing the desktop. */
export async function captureConversationRect(rect: Rect) {
  const { width, height, x, y } = rect;
  if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1 || width * height > 32_000_000) {
    throw new Error('Invalid export rectangle');
  }
  const root = captureRoot(rect);
  const bounds = root.getBoundingClientRect();
  const copy = root.cloneNode(true) as HTMLElement;
  const style = getComputedStyle(root);
  inlineImages(root, copy);
  copy.querySelectorAll('script,iframe,object,embed,video,audio,style,link,source').forEach(node => node.remove());
  const scrolling = root.classList.contains('cowork-export-capturing');
  const gutter = scrolling ? Math.max(0, (bounds.width - root.clientWidth) / 2) : 0;
  for (const [key, value] of Object.entries({
    position: 'absolute', top: bounds.top - y - root.scrollTop + 'px', left: bounds.left - x - root.scrollLeft + gutter + 'px',
    width: root.clientWidth + 'px', height: Math.max(root.scrollHeight, root.clientHeight) + 'px',
    overflow: 'visible', margin: '0', transform: 'none', 'max-height': 'none', 'scrollbar-gutter': 'auto',
    color: style.color, 'font-family': style.fontFamily, 'font-size': style.fontSize, 'line-height': style.lineHeight,
  })) copy.style.setProperty(key, value, 'important');

  const wrapper = document.createElement('div');
  wrapper.className = document.body.className;
  wrapper.style.cssText = 'position:relative;overflow:hidden;width:100%;height:100%';
  const css = document.createElement('style');
  css.textContent = pageCss() + '\n*{animation:none!important;transition:none!important}';
  wrapper.append(css, copy);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', document.documentElement.className);
  svg.setAttribute('style', document.documentElement.style.cssText);
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  const viewport = document.createElementNS(svg.namespaceURI, 'foreignObject');
  viewport.setAttribute('width', '100%');
  viewport.setAttribute('height', '100%');
  viewport.append(wrapper);
  svg.append(viewport);
  const image = new Image();
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
  await image.decode();
  const canvas = document.createElement('canvas');
  const scale = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas available');
  let background: HTMLElement | null = root;
  while (background && getComputedStyle(background).backgroundColor === 'rgba(0, 0, 0, 0)') background = background.parentElement;
  ctx.fillStyle = background ? getComputedStyle(background).backgroundColor : '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return { width: canvas.width, height: canvas.height, pngBase64: canvas.toDataURL(PNG).slice(PREFIX.length) };
}

export const imageExports: Methods = {
  async captureImageChunk({ rect }) {
    try { return { success: true, ...await captureConversationRect(rect) }; }
    catch (error) { return { success: false, error: errorMessage(error) }; }
  },
  async saveResultImage({ pngBase64, defaultFileName }) {
    try {
      const bytes = Uint8Array.from(atob(pngBase64), c => c.charCodeAt(0));
      const path = (defaultFileName || 'LobsterAI').replace(/[\\/]/g, '_').replace(/(?:\.png)?$/i, '.png');
      downloadBlob(new Blob([bytes], { type: PNG }), path);
      return { success: true, path };
    } catch (error) { return { success: false, error: errorMessage(error) }; }
  },
  async exportResultImage({ rect, defaultFileName }) {
    const result = await imageExports.captureImageChunk({ rect });
    return result.pngBase64 ? imageExports.saveResultImage({ pngBase64: result.pngBase64, defaultFileName }) : result;
  },
};
