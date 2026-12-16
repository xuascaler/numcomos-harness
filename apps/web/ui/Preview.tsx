import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import { memo, useEffect, useState } from 'react';

const markdown = new MarkdownIt({ breaks: true });
const tags = 'p br h1 h2 h3 h4 h5 h6 code pre blockquote ul ol li em strong b i del s hr table thead tbody tr td th div span details summary'.split(' ');
export const Preview = memo(function Preview({ text, html = false }: { text: string; html?: boolean }) {
  const clean = DOMPurify.sanitize(html ? text : markdown.render(text), {
    ALLOWED_TAGS: tags, ALLOWED_ATTR: [], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  });
  return <div className="prose" dangerouslySetInnerHTML={{ __html: clean }} />;
});

export function Picture({ blob, name }: { blob: Blob; name: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const src = URL.createObjectURL(blob);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  return url ? <img className="picture" src={url} alt={name} /> : null;
}
