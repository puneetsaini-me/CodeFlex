/* Minimal, XSS-safe markdown renderer for the chat webview. Pure function; also loadable from Node for tests. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LocalAIMarkdown = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // path/to/file.ext:12 or :12-30  (only conservative path characters are linkified)
  var REF = /(^|[\s(\[`'"])((?:[A-Za-z0-9_.\-]+\/)*[A-Za-z0-9_.\-]+\.[A-Za-z0-9]{1,6}):(\d+)(?:-(\d+))?/g;

  function inline(escaped) {
    var out = escaped;
    var codes = [];
    out = out.replace(/`([^`\n]+)`/g, function (_m, c) { codes.push(c); return '\u0000C' + (codes.length - 1) + '\u0000'; });
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, '$1<em>$2</em>');
    out = out.replace(REF, function (_m, pre, file, line, end) {
      return pre + '<a href="#" class="ref" data-file="' + file + '" data-line="' + line + '">' + file + ':' + line + (end ? '-' + end : '') + '</a>';
    });
    out = out.replace(/\u0000C(\d+)\u0000/g, function (_m, i) {
      var c = codes[+i];
      var ref = /^((?:[A-Za-z0-9_.\-]+\/)*[A-Za-z0-9_.\-]+\.[A-Za-z0-9]{1,6}):(\d+)(?:-\d+)?$/.exec(c.replace(/&amp;/g, '&'));
      if (ref) return '<a href="#" class="ref" data-file="' + ref[1] + '" data-line="' + ref[2] + '"><code>' + c + '</code></a>';
      return '<code>' + c + '</code>';
    });
    return out;
  }

  function renderMarkdown(text) {
    var blocks = [];
    var src = String(text == null ? '' : text).replace(/\r\n/g, '\n');
    // fenced code (also an unterminated fence while streaming)
    src = src.replace(/```([\w+-]*)\n([\s\S]*?)(?:```|$)/g, function (_m, lang, code) {
      blocks.push('<pre><code' + (lang ? ' class="lang-' + escapeHtml(lang) + '"' : '') + '>' + escapeHtml(code.replace(/\n$/, '')) + '</code></pre>');
      return '\n\u0000B' + (blocks.length - 1) + '\u0000\n';
    });
    var lines = src.split('\n');
    var html = [];
    var list = null; // 'ul' | 'ol'
    var para = [];
    function flushPara() { if (para.length) { html.push('<p>' + inline(escapeHtml(para.join('\n'))).replace(/\n/g, '<br>') + '</p>'); para = []; } }
    function closeList() { if (list) { html.push('</' + list + '>'); list = null; } }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var b = /^\u0000B(\d+)\u0000$/.exec(line.trim());
      if (b) { flushPara(); closeList(); html.push(blocks[+b[1]]); continue; }
      var h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) { flushPara(); closeList(); var lvl = Math.min(6, h[1].length + 2); html.push('<h' + lvl + '>' + inline(escapeHtml(h[2])) + '</h' + lvl + '>'); continue; }
      var ul = /^\s*[-*]\s+(.*)$/.exec(line);
      var ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (ul || ol) {
        flushPara();
        var kind = ul ? 'ul' : 'ol';
        if (list !== kind) { closeList(); html.push('<' + kind + '>'); list = kind; }
        html.push('<li>' + inline(escapeHtml((ul || ol)[1])) + '</li>');
        continue;
      }
      if (line.trim() === '') { flushPara(); closeList(); continue; }
      closeList();
      para.push(line);
    }
    flushPara(); closeList();
    return html.join('\n');
  }

  return { renderMarkdown: renderMarkdown, escapeHtml: escapeHtml };
});
