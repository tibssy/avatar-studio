/**
 * Small, dependency-free, HTML-escaping Markdown renderer for on-device chat
 * replies. It intentionally supports the subset LLM replies use in a compact
 * bubble: paragraphs, line breaks, headings, bold/italic/strikethrough, inline
 * code, fenced code blocks, blockquotes, ordered/unordered lists, rules and
 * http(s)/mailto links. Raw HTML is always escaped.
 */
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

function safeHref(escapedUrl: string): string | null {
  const href = escapedUrl.trim();
  return /^(https?:\/\/|mailto:)/i.test(href) ? href : null;
}

function applyEmphasis(text: string): string {
  return text
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g, '$1<em>$2</em>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
}

function renderInline(raw: string): string {
  let text = escapeHtml(raw.replace(/\u0000/g, ''));
  const codeTokens: string[] = [];
  const linkTokens: string[] = [];

  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const token = `\u0000C${codeTokens.length}\u0000`;
    codeTokens.push(`<code>${code}</code>`);
    return token;
  });
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => {
    const href = safeHref(url);
    if (!href) return label;
    const token = `\u0000L${linkTokens.length}\u0000`;
    linkTokens.push(
      `<a href="${href}" target="_blank" rel="noopener noreferrer">${applyEmphasis(label)}</a>`,
    );
    return token;
  });

  text = applyEmphasis(text);
  text = text.replace(/\u0000L(\d+)\u0000/g, (_match, index: string) => linkTokens[Number(index)] ?? '');
  text = text.replace(/\u0000C(\d+)\u0000/g, (_match, index: string) => codeTokens[Number(index)] ?? '');
  return text;
}

function renderBlocks(lines: string[]): string {
  const html: string[] = [];
  const paragraph: string[] = [];
  const flushParagraph = (): void => {
    if (!paragraph.length) return;
    html.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`);
    paragraph.length = 0;
  };

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const fence = /^\s{0,3}```\s*([^\s`]*)\s*$/.exec(line);
    if (fence) {
      flushParagraph();
      const language = fence[1] ?? '';
      i += 1;
      const code: string[] = [];
      while (i < lines.length && !/^\s{0,3}```\s*$/.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      html.push(
        `<pre><code${language ? ` class="language-${escapeHtml(language)}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`,
      );
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      i += 1;
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushParagraph();
      html.push('<hr>');
      i += 1;
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^\s{0,3}>\s?/.test(line)) {
      flushParagraph();
      const quote: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote>${renderBlocks(quote)}</blockquote>`);
      continue;
    }
    const listStart = /^\s{0,3}([-*+]|\d+[.)])\s+/.exec(line);
    if (listStart) {
      flushParagraph();
      const ordered = /\d/.test(listStart[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const item = /^\s{0,3}([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!item) break;
        if (/\d/.test(item[1]) !== ordered) break;
        let content = item[2];
        i += 1;
        while (
          i < lines.length &&
          /^\s{2,}\S/.test(lines[i]) &&
          !/^\s{0,3}(?:[-*+]|\d+[.)])\s+/.test(lines[i])
        ) {
          content += ` ${lines[i].trim()}`;
          i += 1;
        }
        items.push(`<li>${renderInline(content)}</li>`);
      }
      html.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
      continue;
    }
    paragraph.push(line.trim());
    i += 1;
  }
  flushParagraph();
  return html.join('');
}

export function renderMarkdown(source: string): string {
  const input = String(source ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  if (!input.trim()) return '';
  return renderBlocks(input.split('\n'));
}

/** Strip Markdown formatting before streaming text to TTS. */
export function markdownToPlainText(source: string): string {
  return String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/```[^\n]*\n?/g, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/gm, ' ')
    .replace(/(\*\*\*|\*\*|__|~~|\*|_)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}
