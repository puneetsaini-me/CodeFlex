import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
const require_ = createRequire(process.cwd() + '/');
const { renderMarkdown, escapeHtml } = require_(process.cwd() + '/media/markdown.js');

describe('chat markdown renderer (XSS safety + features)', () => {
  it('escapes HTML everywhere, including inside code and attributes', () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> **b** `<script>` ```\n<b>x</b>\n```');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>');
  });
  it('cannot inject through file-reference attributes', () => {
    const html = renderMarkdown('see "><script>alert(1)</script>.ts:3 and a/b"onmouseover=x".ts:4');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/onmouseover=x"/);
  });
  it('linkifies path:line references, including inside inline code', () => {
    const html = renderMarkdown('Auth is in src/auth.js:6 and `src/http.js:8-12`.');
    expect(html).toContain('data-file="src/auth.js" data-line="6"');
    expect(html).toContain('data-file="src/http.js" data-line="8"');
  });
  it('renders headings, lists, bold, code fences with language, and tolerates an unterminated fence (streaming)', () => {
    const html = renderMarkdown('## Plan\n1. one\n2. two\n- a\n- b\n\n**done**\n```ts\nconst x = 1;');
    expect(html).toContain('<h4>Plan</h4>');
    expect(html).toContain('<ol>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<strong>done</strong>');
    expect(html).toContain('<code class="lang-ts">const x = 1;</code>');
  });
  it('escapeHtml', () => { expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;'); });
});
