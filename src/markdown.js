import { Marked } from "marked";

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(href) {
  if (!href) return "#";
  const trimmed = String(href).trim();
  if (/^(https?:|mailto:|#)/i.test(trimmed)) return trimmed;
  return "#";
}

const renderer = {
  html({ text }) {
    return escapeHtml(text);
  },
  code({ text, lang }) {
    const language = (lang || "").trim().split(/\s+/)[0] || "text";
    return `
      <div class="md-code-block">
        <div class="md-code-head">
          <span class="md-code-lang">${escapeHtml(language)}</span>
          <button type="button" class="md-copy-btn" data-copy-code>复制</button>
        </div>
        <pre><code>${escapeHtml(text)}</code></pre>
      </div>
    `;
  },
  table(token) {
    const header = token.header
      .map((cell) => `<th>${this.parser.parseInline(cell.tokens)}</th>`)
      .join("");
    const rows = token.rows
      .map(
        (row) =>
          `<tr>${row.map((cell) => `<td>${this.parser.parseInline(cell.tokens)}</td>`).join("")}</tr>`,
      )
      .join("");
    return `<div class="md-table-wrap"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
  },
  link({ href, title, tokens }) {
    const text = this.parser.parseInline(tokens);
    const url = escapeHtml(safeHref(href));
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return `<a href="${url}"${titleAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
  },
  image({ href, title, text }) {
    const safeUrl = safeHref(href);
    const label = escapeHtml(text || title || safeUrl);
    if (safeUrl !== "#") {
      return `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">[图片: ${label}]</a>`;
    }
    return `<span>[图片: ${label}]</span>`;
  },
};

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer,
});

export function renderMarkdown(text) {
  if (!text) return "";
  try {
    return md.parse(String(text));
  } catch {
    return `<pre class="md-fallback">${escapeHtml(text)}</pre>`;
  }
}
