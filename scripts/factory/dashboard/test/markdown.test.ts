import { describe, expect, test } from 'vitest';
import { renderMarkdown } from '../src/markdown.ts';

describe('safe Markdown renderer', () => {
  test('renders headings, paragraphs, lists, blockquotes, tables, code and inline formatting', () => {
    const md = [
      '# Main heading',
      '',
      'First paragraph with **bold**, *italic*, _also italic_, `inline_code`, and ~~old~~.',
      'Second line in paragraph with snake_case_name intact.',
      '',
      '## Options table',
      '',
      '| Option | Risk |',
      '| --- | --- |',
      '| A | Low |',
      '| B | Medium |',
      '',
      '- Bullet one',
      '- Bullet two',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '> Quoted note',
      '',
      '```ts',
      'const x = a < b && c > d;',
      '```',
      '',
      '---',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<h4>Main heading</h4>');
    expect(html).toContain('<h4>Options table</h4>');
    expect(html).toContain(
      '<p>First paragraph with <strong>bold</strong>, <em>italic</em>, <em>also italic</em>, <code>inline_code</code>, and <del>old</del>.<br>Second line in paragraph with snake_case_name intact.</p>',
    );
    expect(html).toContain(
      '<div class="md-table-wrap"><table><thead><tr><th>Option</th><th>Risk</th></tr></thead><tbody><tr><td>A</td><td>Low</td></tr><tr><td>B</td><td>Medium</td></tr></tbody></table></div>',
    );
    expect(html).toContain('<ul><li>Bullet one</li><li>Bullet two</li></ul>');
    expect(html).toContain('<ol><li>Step one</li><li>Step two</li></ol>');
    expect(html).toContain('<blockquote><p>Quoted note</p></blockquote>');
    expect(html).toContain(
      '<pre><code>const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>',
    );
    expect(html).toContain('<hr>');
    expect(html).not.toMatch(/\bid=/i);
    expect(html).not.toMatch(/\bstyle=/i);
  });

  test('escapes all raw HTML and never renders images', () => {
    const hostile = [
      '<script>alert(1)</script>',
      '<img src=x onerror="alert(2)">',
      '<svg onload=alert(3)><a href="javascript:alert(4)">click</a></svg>',
      '<details open ontoggle=alert(5)>secret</details>',
      '<!-- comment -->',
      '![tracking pixel](https://github.com/acme/shop/raw/main/x.png)',
    ].join('\n\n');

    const html = renderMarkdown(hostile);
    expect(html).not.toMatch(/<(?:script|img|svg|details|a)\b/i);
    expect(html).not.toContain('<!--');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;');
    expect(html).toContain('tracking pixel');
  });

  test('allows links only to https://github.com/ and strips all other URLs to plain text', () => {
    const md = [
      'Allowed: [Issue #3621](https://github.com/acme/shop/issues/3621#issuecomment-7869187002)',
      'Bare allowed: https://github.com/acme/shop/pull/42.',
      'HTTP refused: [http](http://github.com/acme/shop/issues/1)',
      'Subdomain refused: [gist](https://gist.github.com/acme/123)',
      'Lookalike refused: [evil](https://github.com.evil.example/acme/shop)',
      `Userinfo refused: [cred](https://${['user', 'github.com'].join('@')}/acme/shop)`,
      'Port refused: [port](https://github.com:8443/acme/shop)',
      'JS refused: [xss](javascript:alert(1))',
      'Data refused: [data](data:text/html,<script>alert(1)</script>)',
      'Other host refused: [docs](https://example.com/guide) and https://example.com/raw',
    ].join('\n');

    const html = renderMarkdown(md);
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      'https://github.com/acme/shop/issues/3621#issuecomment-7869187002',
      'https://github.com/acme/shop/pull/42',
    ]);
    expect(html).toContain(
      '<a href="https://github.com/acme/shop/issues/3621#issuecomment-7869187002" target="_blank" rel="noopener noreferrer">Issue #3621</a>',
    );
    expect(html).toContain(
      '<a href="https://github.com/acme/shop/pull/42" target="_blank" rel="noopener noreferrer">https://github.com/acme/shop/pull/42</a>.',
    );
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).not.toContain('example.com/guide"');
  });

  test('handles uppercase HTTPS bare GitHub URLs and bounded adversarial 32 KiB inputs in linear time', () => {
    const upper = renderMarkdown('See HTTPS://github.com/acme/shop/pull/42.');
    expect(upper).toContain(
      '<a href="https://github.com/acme/shop/pull/42" target="_blank" rel="noopener noreferrer">HTTPS://github.com/acme/shop/pull/42</a>.',
    );

    const payloads = [
      '['.repeat(3000) + 'a' + '](x)'.repeat(3000),
      '['.repeat(32_000),
      'https://github.com/' + ')'.repeat(32_000),
      '*a '.repeat(10_900),
      '`a'.repeat(16_000),
    ];
    for (const payload of payloads) {
      const started = performance.now();
      const html = renderMarkdown(payload);
      const elapsed = performance.now() - started;
      expect(html.length).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(100);
    }
  });
});
