/**
 * Minimal XML scanner that records the exact source offsets of every element
 * and attribute. The editor never re-serializes XML: it computes text splices
 * against these offsets (spec RT-4), so everything it does not touch survives
 * byte-for-byte.
 *
 * Scope: well-formed XML as found in XSD files. Not a validating parser.
 */

export class XmlSyntaxError extends Error {
  constructor(
    message: string,
    public offset: number,
    public line: number,
    public column: number,
  ) {
    super(`${message} (line ${line}, column ${column})`);
    this.name = 'XmlSyntaxError';
  }
}

export interface XAttr {
  /** qualified name as written */
  name: string;
  prefix: string | null;
  local: string;
  /** entity-decoded value */
  value: string;
  /** start of the whitespace run that precedes the attribute */
  wsStart: number;
  /** offset of the first character of the name */
  start: number;
  /** offset just after the closing quote */
  end: number;
  /** offsets of the value text between the quotes */
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'";
}

export interface XElement {
  name: string;
  prefix: string | null;
  local: string;
  /** offset of '<' */
  start: number;
  /** offset just after the name in the start tag */
  nameEnd: number;
  /** offset just after '>' of the start tag */
  openEnd: number;
  /** offset of '</' of the end tag, or -1 when self-closing */
  closeStart: number;
  /** offset just after the final '>' */
  end: number;
  selfClosing: boolean;
  attrs: XAttr[];
  children: XElement[];
  parent: XElement | null;
  /** in-scope namespace declarations; '' key is the default namespace */
  scope: Map<string, string>;
  /** assigned by XsdDocument: stable path id */
  id: string;
}

export interface XmlDoc {
  root: XElement;
  text: string;
}

export function lineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) {
    line++;
    last = i;
  }
  return { line, column: offset - last };
}

function fail(text: string, offset: number, msg: string): never {
  const { line, column } = lineCol(text, offset);
  throw new XmlSyntaxError(msg, offset, line, column);
}

const NAME_END = /[\s/>=]/;
const WS = /\s/;

function splitName(qname: string): { prefix: string | null; local: string } {
  const i = qname.indexOf(':');
  return i === -1 ? { prefix: null, local: qname } : { prefix: qname.slice(0, i), local: qname.slice(i + 1) };
}

export function decodeEntities(s: string): string {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (m, g: string) => {
    switch (g) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'amp': return '&';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const cp = g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        try { return String.fromCodePoint(cp); } catch { return m; }
      }
    }
  });
}

export function escapeAttr(value: string, quote: '"' | "'"): string {
  let v = value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  v = quote === '"' ? v.replace(/"/g, '&quot;') : v.replace(/'/g, '&apos;');
  return v;
}

export function parseXml(text: string): XmlDoc {
  let pos = 0;
  const n = text.length;
  const stack: XElement[] = [];
  let root: XElement | null = null;
  const baseScope = new Map<string, string>([['xml', 'http://www.w3.org/XML/1998/namespace']]);

  const skipWs = () => { while (pos < n && WS.test(text[pos])) pos++; };

  while (pos < n) {
    const lt = text.indexOf('<', pos);
    if (lt === -1) {
      if (text.slice(pos).trim() !== '' && stack.length === 0 && root) fail(text, pos, 'Content after the root element');
      break;
    }
    if (stack.length === 0 && root && text.slice(pos, lt).trim() !== '') fail(text, pos, 'Content after the root element');

    if (text.startsWith('<!--', lt)) {
      const e = text.indexOf('-->', lt + 4);
      if (e === -1) fail(text, lt, 'Unterminated comment');
      pos = e + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const e = text.indexOf(']]>', lt + 9);
      if (e === -1) fail(text, lt, 'Unterminated CDATA section');
      pos = e + 3;
    } else if (text.startsWith('<?', lt)) {
      const e = text.indexOf('?>', lt + 2);
      if (e === -1) fail(text, lt, 'Unterminated processing instruction');
      pos = e + 2;
    } else if (text.startsWith('<!', lt)) {
      // DOCTYPE (with optional internal subset)
      let i = lt + 2;
      let depth = 0;
      let quote = '';
      for (; i < n; i++) {
        const c = text[i];
        if (quote) { if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
      }
      if (i >= n) fail(text, lt, 'Unterminated declaration');
      pos = i + 1;
    } else if (text.startsWith('</', lt)) {
      const gt = text.indexOf('>', lt + 2);
      if (gt === -1) fail(text, lt, 'Unterminated end tag');
      const name = text.slice(lt + 2, gt).trim();
      const top = stack.pop();
      if (!top) fail(text, lt, `Unexpected end tag </${name}>`);
      if (top.name !== name) fail(text, lt, `End tag </${name}> does not match <${top.name}>`);
      top.closeStart = lt;
      top.end = gt + 1;
      pos = gt + 1;
    } else {
      // start tag
      pos = lt + 1;
      const nameStart = pos;
      while (pos < n && !NAME_END.test(text[pos])) pos++;
      const name = text.slice(nameStart, pos);
      if (!name) fail(text, lt, 'Missing element name');
      const { prefix, local } = splitName(name);
      const el: XElement = {
        name, prefix, local, start: lt, nameEnd: pos, openEnd: -1, closeStart: -1, end: -1,
        selfClosing: false, attrs: [], children: [], parent: stack[stack.length - 1] ?? null,
        scope: baseScope, id: '',
      };
      let nsDecls: Array<[string, string]> | null = null;

      for (;;) {
        const wsStart = pos;
        skipWs();
        if (pos >= n) fail(text, lt, `Unterminated start tag <${name}>`);
        const c = text[pos];
        if (c === '>') { pos++; el.openEnd = pos; break; }
        if (c === '/' && text[pos + 1] === '>') { pos += 2; el.openEnd = pos; el.end = pos; el.selfClosing = true; break; }
        if (wsStart === pos) fail(text, pos, 'Expected whitespace between attributes');
        const aStart = pos;
        while (pos < n && !NAME_END.test(text[pos])) pos++;
        const aName = text.slice(aStart, pos);
        if (!aName) fail(text, pos, 'Invalid attribute name');
        skipWs();
        if (text[pos] !== '=') fail(text, pos, `Attribute "${aName}" has no value`);
        pos++;
        skipWs();
        const q = text[pos];
        if (q !== '"' && q !== "'") fail(text, pos, `Attribute "${aName}" value must be quoted`);
        const vStart = pos + 1;
        const vEnd = text.indexOf(q, vStart);
        if (vEnd === -1) fail(text, pos, `Unterminated value for attribute "${aName}"`);
        if (text.slice(vStart, vEnd).indexOf('<') !== -1) fail(text, vStart, `"<" is not allowed in attribute "${aName}"`);
        pos = vEnd + 1;
        if (el.attrs.some(a => a.name === aName)) fail(text, aStart, `Duplicate attribute "${aName}"`);
        const sp = splitName(aName);
        const value = decodeEntities(text.slice(vStart, vEnd));
        el.attrs.push({
          name: aName, prefix: sp.prefix, local: sp.local, value,
          wsStart, start: aStart, end: pos, valueStart: vStart, valueEnd: vEnd, quote: q,
        });
        if (aName === 'xmlns') (nsDecls ??= []).push(['', value]);
        else if (sp.prefix === 'xmlns') (nsDecls ??= []).push([sp.local, value]);
      }

      const parent = el.parent;
      const parentScope = parent ? parent.scope : baseScope;
      if (nsDecls) {
        const m = new Map(parentScope);
        for (const [p, uri] of nsDecls) m.set(p, uri);
        el.scope = m;
      } else {
        el.scope = parentScope;
      }

      if (parent) parent.children.push(el);
      else if (root) fail(text, lt, 'Multiple root elements');
      else root = el;

      if (!el.selfClosing) stack.push(el);
    }
  }

  if (stack.length) fail(text, n, `Element <${stack[stack.length - 1].name}> is not closed`);
  if (!root) fail(text, 0, 'No root element found');
  return { root, text };
}

/** Resolve a prefixed or unprefixed QName used as an element name. */
export function resolveElementNs(el: XElement): string | null {
  return el.scope.get(el.prefix ?? '') ?? null;
}

/** Resolve a QName found in an attribute value (unprefixed -> default namespace). */
export function resolveQName(el: XElement, qname: string): { ns: string | null; prefix: string | null; local: string } | null {
  const q = qname.trim();
  if (!q) return null;
  const { prefix, local } = splitName(q);
  if (!local) return null;
  if (prefix === null) return { ns: el.scope.get('') ?? null, prefix: null, local };
  const ns = el.scope.get(prefix);
  return { ns: ns ?? null, prefix, local };
}
