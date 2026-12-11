/**
 * BlockNote <-> Markdown converters.
 *
 * Key fix from POC: markdownToBlockNote handles indented lines as nested
 * children instead of flattening them into top-level paragraphs.
 */

// --- HTML entity decoding and tag conversion ---

const HTML_ENTITIES = {
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decodeHtmlEntities(text) {
  return text.replace(/&(?:lt|gt|amp|quot|#39|apos|nbsp);/g, (match) => HTML_ENTITIES[match] || match);
}

/**
 * Convert HTML tags embedded in BlockNote text content to Markdown.
 * Handles common tags: h1-h6, p, strong, em, code, a, br, ul/ol/li, table.
 */
function htmlToMarkdown(html) {
  let md = html;

  // Headings
  md = md.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h[1-6]>/gi, (_, level, content) => {
    return '#'.repeat(Number(level)) + ' ' + content.trim();
  });

  // Bold
  md = md.replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**');
  md = md.replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**');

  // Italic
  md = md.replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*');
  md = md.replace(/<i[^>]*>([\s\S]*?)<\/i>/gi, '*$1*');

  // Code
  md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');

  // Links
  md = md.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');

  // Line breaks
  md = md.replace(/<br\s*\/?>/gi, '\n');

  // List items
  md = md.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1');

  // Table conversion (basic)
  md = md.replace(/<thead>([\s\S]*?)<\/thead>/gi, (_, content) => {
    const headers = [];
    content.replace(/<th[^>]*>([\s\S]*?)<\/th>/gi, (_, cell) => {
      headers.push(cell.trim());
    });
    if (headers.length === 0) return '';
    return '| ' + headers.join(' | ') + ' |\n| ' + headers.map(() => '---').join(' | ') + ' |';
  });
  md = md.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, content) => {
    const cells = [];
    content.replace(/<td[^>]*>([\s\S]*?)<\/td>/gi, (_, cell) => {
      cells.push(cell.trim());
    });
    if (cells.length === 0) return '';
    return '\n| ' + cells.join(' | ') + ' |';
  });

  // Strip remaining tags
  md = md.replace(/<\/?(?:p|div|span|ul|ol|table|tbody|thead|tr|th|td|section|article|header|footer|nav|main|aside|figure|figcaption|blockquote)[^>]*>/gi, '');

  return md.trim();
}

/**
 * Check if text contains HTML tags (after entity decoding).
 */
function containsHtmlTags(text) {
  return /<[a-z][a-z0-9]*[\s>\/]/i.test(text);
}

// --- BlockNote -> Markdown ---

// PL376: links (BlockNote inline `link`: href + content, sem text). Mesma regra no back, front e planko-agent.
const LINK_SCHEME = /^(?:https?|mailto):/i;
const HREF_ESCAPES = { '(': '%28', ')': '%29' };
const escapeLinkLabel = (label) => label.replace(/\r?\n/g, ' ').replace(/[\\[\]]/g, '\\$&');
const encodeLinkHref = (href) => href.replace(/[()\s]/g, (c) => HREF_ESCAPES[c] || encodeURIComponent(c));

function linkToMarkdown(item) {
  const content = typeof item.content === 'string' ? [{ type: 'text', text: item.content }] : item.content;
  const label = inlineToMarkdown(content);
  // the back stores the description after xss-clean: a `<` in the href arrives as `&lt;` (same decode as the label's text)
  const href = typeof item.href === 'string' ? decodeHtmlEntities(item.href).trim() : '';
  if (!href || !LINK_SCHEME.test(href)) return label;
  return `[${escapeLinkLabel(label || href)}](${encodeLinkHref(href)})`;
}

export function inlineToMarkdown(content) {
  if (!content || !Array.isArray(content)) return '';
  return content
    .map((item) => {
      if (item && item.type === 'link') return linkToMarkdown(item);
      let text = item.text || '';
      if (!text) return '';

      // Decode HTML entities first
      text = decodeHtmlEntities(text);

      // If text contains HTML tags, convert them to Markdown
      if (containsHtmlTags(text)) {
        text = htmlToMarkdown(text);
      }

      const s = item.styles || {};
      if (s.code) text = `\`${text}\``;
      if (s.strikethrough) text = `~~${text}~~`;
      if (s.italic) text = `*${text}*`;
      if (s.bold) text = `**${text}**`;
      return text;
    })
    .join('');
}

export function blockNoteToMarkdown(blocks, indent = 0) {
  if (!blocks || !Array.isArray(blocks)) return '';
  const prefix = '  '.repeat(indent);
  const lines = [];

  for (const block of blocks) {
    const text = inlineToMarkdown(block.content);

    switch (block.type) {
      case 'heading': {
        const level = block.props?.level || 1;
        lines.push(`${prefix}${'#'.repeat(level)} ${text}`);
        break;
      }
      case 'bulletListItem':
        lines.push(`${prefix}- ${text}`);
        break;
      case 'numberedListItem':
        lines.push(`${prefix}1. ${text}`);
        break;
      case 'checkListItem': {
        const checked = block.props?.checked ? 'x' : ' ';
        lines.push(`${prefix}- [${checked}] ${text}`);
        break;
      }
      case 'paragraph':
      default:
        lines.push(`${prefix}${text}`);
        break;
    }

    if (block.children && block.children.length > 0) {
      const childMd = blockNoteToMarkdown(block.children, indent + 1);
      lines.push(childMd);
    }
  }

  return lines.join('\n');
}

// --- Markdown -> BlockNote ---

/** Inline `**b**`, `*i*`, `~~s~~`, `` `c` `` -> styled text items; a lone `*`, `~` or `` ` `` stays as text. */
function parseStyledText(text) {
  const content = [];
  // Order: bold (**), italic (*), strikethrough (~~), code (`)
  const regex = /(\*\*(.+?)\*\*|\*(.+?)\*|~~(.+?)~~|`(.+?)`|([^*~`]+)|([*~`]))/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match[2]) {
      content.push({ type: 'text', text: match[2], styles: { bold: true } });
    } else if (match[3]) {
      content.push({ type: 'text', text: match[3], styles: { italic: true } });
    } else if (match[4]) {
      content.push({
        type: 'text',
        text: match[4],
        styles: { strikethrough: true },
      });
    } else if (match[5]) {
      content.push({ type: 'text', text: match[5], styles: { code: true } });
    } else {
      content.push({ type: 'text', text: match[6] ?? match[7], styles: {} });
    }
  }
  return content.length > 0 ? content : [{ type: 'text', text, styles: {} }];
}

// A code span is consumed (stays text, styled by parseStyledText) so `[x](y)` inside backticks is never a link.
// Label: escapes or any char but \ [ ] newline. Href: no whitespace, one level of balanced (parentheses).
const LINK_OR_CODE = /`[^`\n]+`|\[((?:\\.|[^\\[\]\n])*)\]\(((?:[^\s()]|\([^\s()]*\))+)\)/g;
const unescapeLabel = (s) => s.replace(/\\([\\[\]])/g, '$1');
const decodeHref = (s) => s.replace(/%28/gi, '(').replace(/%29/gi, ')');

/** Inline Markdown -> BlockNote items: `[text](url)` (http, https, mailto only) becomes a link; the rest, styled text. */
export function parseInlineMarkdown(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(LINK_OR_CODE)) {
    if (m[2] === undefined) continue; // code span
    const href = decodeHref(m[2]);
    if (!LINK_SCHEME.test(href)) continue; // javascript:, data:, relative... stay literal text
    if (m.index > last) out.push(...parseStyledText(text.slice(last, m.index)));
    const label = unescapeLabel(m[1]);
    out.push({ type: 'link', href, content: parseStyledText(label || href) });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...parseStyledText(text.slice(last)));
  return out.length > 0 ? out : [{ type: 'text', text, styles: {} }];
}

function makeBlock(type, text, props = {}) {
  return {
    type,
    props: {
      backgroundColor: 'default',
      textColor: 'default',
      textAlignment: 'left',
      ...props,
    },
    content: parseInlineMarkdown(text),
    children: [],
  };
}

/**
 * Determine the indentation level of a line (number of 2-space indents).
 */
function indentLevel(line) {
  const match = line.match(/^( *)/);
  if (!match) return 0;
  return Math.floor(match[1].length / 2);
}

/**
 * Parse a trimmed line into a block (without children).
 */
function parseLine(trimmed) {
  const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
  if (headingMatch) {
    return makeBlock('heading', headingMatch[2], {
      level: headingMatch[1].length,
      isToggleable: false,
    });
  }

  const checkMatch = trimmed.match(/^-\s+\[([ xX])\]\s+(.*)$/);
  if (checkMatch) {
    return makeBlock('checkListItem', checkMatch[2], {
      checked: checkMatch[1] !== ' ',
    });
  }

  const bulletMatch = trimmed.match(/^-\s+(.*)$/);
  if (bulletMatch) {
    return makeBlock('bulletListItem', bulletMatch[1]);
  }

  const numberedMatch = trimmed.match(/^\d+\.\s+(.*)$/);
  if (numberedMatch) {
    return makeBlock('numberedListItem', numberedMatch[1]);
  }

  return makeBlock('paragraph', trimmed);
}

/**
 * Convert markdown string to BlockNote blocks, preserving nesting.
 *
 * Indented lines (2-space increments) become children of the preceding
 * block at the parent indent level. This fixes the POC which flattened
 * all lines into top-level blocks.
 */
export function markdownToBlockNote(md) {
  if (!md) return [];
  const lines = md.split('\n');

  // Recursive helper: parse lines[start..end) at the given base indent level.
  function parseRange(start, end, baseIndent) {
    const blocks = [];
    let i = start;

    while (i < end) {
      const line = lines[i];
      const level = indentLevel(line);
      const trimmed = line.trimStart();

      if (trimmed === '') {
        // Empty lines become empty paragraphs at base level
        blocks.push(makeBlock('paragraph', ''));
        i++;
        continue;
      }

      if (level < baseIndent) {
        // Shouldn't happen in well-formed input, but handle gracefully
        break;
      }

      if (level > baseIndent) {
        // This line is indented deeper than expected — attach as children
        // of the last block at baseIndent level.
        const childStart = i;
        while (i < end) {
          const currentTrimmed = lines[i].trim();
          const currentLevel = currentTrimmed === '' ? -1 : indentLevel(lines[i]);

          if (currentTrimmed === '') {
            // Blank line: look ahead to determine if nesting continues
            let nextNonBlank = i + 1;
            while (nextNonBlank < end && lines[nextNonBlank].trim() === '') nextNonBlank++;
            if (nextNonBlank >= end || indentLevel(lines[nextNonBlank]) <= baseIndent) {
              break; // blank line(s) followed by non-indented or EOF = end of nesting
            }
            i++; // blank line within nested content — include it
          } else if (currentLevel <= baseIndent) {
            break; // back to parent level
          } else {
            i++;
          }
        }

        if (blocks.length > 0) {
          blocks[blocks.length - 1].children = parseRange(childStart, i, baseIndent + 1);
        } else {
          // No parent block — create blocks at the deeper level as top-level
          const deeper = parseRange(childStart, i, level);
          blocks.push(...deeper);
        }
        continue;
      }

      // level === baseIndent
      blocks.push(parseLine(trimmed));
      i++;
    }

    return blocks;
  }

  return parseRange(0, lines.length, 0);
}

// --- Convenience helpers ---

export function descriptionToMarkdown(description) {
  if (!description) return '';
  try {
    const blocks =
      typeof description === 'string' ? JSON.parse(description) : description;
    return blockNoteToMarkdown(blocks);
  } catch (_) {
    return typeof description === 'string' ? description : '';
  }
}

export function markdownToDescription(md) {
  if (!md) return null;
  const blocks = markdownToBlockNote(md);
  return JSON.stringify(blocks);
}
