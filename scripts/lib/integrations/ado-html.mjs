// Consume whole tags and comments so quoted markup does not end a container.
const tokens = /<!--[\s\S]*?(?:-->|$)|<plaintext(?=[\s/>])[\s\S]*|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^"'<>])*?>[\s\S]*?(?:<\/\1\s*>|$)|<p>[^<]*<\/p>|<\/?([a-z][\w:-]*)(?:"[^"]*"|'[^']*'|[^"'<>])*>/gi;
const plainParagraph = /^<p>[^<]*<\/p>$/;
const opaqueTags = new Set(['pre', 'code', 'svg', 'math']);
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

export function plainHtmlParagraphs(html) {
  const paragraphs = [], containers = [];
  for (const {0: text, 2: tag, index: start} of html.matchAll(tokens)) {
    const parent = containers.at(-1);
    if (plainParagraph.test(text)) {
      if (!parent?.opaque) paragraphs.push({text, start, preserveSpace: parent?.preserveSpace});
    } else if (tag) {
      const name = tag.toLowerCase();
      if (text.startsWith('</')) {
        const index = containers.findLastIndex(container => container.name === name);
        if (index !== -1) containers.length = index;
      } else if (!voidTags.has(name)) {
        containers.push({name, opaque: parent?.opaque || opaqueTags.has(name),
          preserveSpace: parent?.preserveSpace || /\s(?:style|class)\s*=/i.test(text)});
      }
    }
  }
  return paragraphs;
}

export function normalizeParagraphSpacing(html) {
  if (html === null || !/ +<\/p>/.test(html) || /<(?:style|link)\b/i.test(html)) return html;
  let key = '', offset = 0;
  for (const {text, start, preserveSpace} of plainHtmlParagraphs(html)) {
    if (preserveSpace) continue;
    key += html.slice(offset, start) + text.replace(/ +<\/p>$/, '</p>');
    offset = start + text.length;
  }
  return key + html.slice(offset);
}
