import { XElement, XAttr, XmlDoc, parseXml, resolveElementNs, resolveQName, escapeAttr } from './xml-scan';
import { Edit, applyEdits } from './patch';
import { BUILTIN_TYPES, isLexicallyValid, isNCName } from './builtins';

export const XSD_NS = 'http://www.w3.org/2001/XMLSchema';

export type NodeKind =
  | 'schema' | 'element' | 'attribute' | 'complexType' | 'simpleType'
  | 'sequence' | 'choice' | 'all' | 'group' | 'attributeGroup'
  | 'import' | 'include' | 'redefine' | 'any' | 'anyAttribute'
  | 'complexContent' | 'simpleContent' | 'other';

export interface Caps {
  rename: boolean;
  occurs: boolean;
  type: boolean;
  remove: boolean;
  move: boolean;
  duplicate: boolean;
  addChild: boolean;
  addAttribute: boolean;
}

export interface TreeNode {
  id: string;
  kind: NodeKind;
  name?: string;
  /** value of ref= when the node is a reference */
  ref?: string;
  /** value of type= (or base= for derivations) */
  type?: string;
  /** id of the global type that `type` resolves to in this file */
  typeTargetId?: string;
  min?: string;
  max?: string;
  use?: string;
  isGlobal: boolean;
  anonymousType?: 'complex' | 'simple';
  hasDefault?: boolean;
  caps: Caps;
  readOnlyReason?: string;
  /** true for nodes shown inline from a referenced type (editing them edits the type) */
  viaRef?: boolean;
  children: TreeNode[];
}

export type XsdErrorCode =
  | 'NOT_XSD' | 'NODE_NOT_FOUND' | 'NOT_ALLOWED' | 'INVALID_NAME' | 'DUPLICATE_NAME'
  | 'INVALID_OCCURS' | 'INVALID_TYPE' | 'HAS_REFERENCES' | 'UNSUPPORTED_LAYOUT'
  | 'PRODUCED_INVALID_XML';

export class XsdError extends Error {
  constructor(public code: XsdErrorCode, message: string) {
    super(message);
    this.name = 'XsdError';
  }
}

export interface OpResult {
  doc: XsdDocument;
  /** human readable line for the change summary */
  message: string;
  warnings: string[];
  referencesUpdated?: number;
  newId?: string;
}

export interface Reference {
  nodeId: string;
  attr: string;
  line: number;
}

type Space = 'element' | 'type' | 'attribute' | 'group' | 'attributeGroup';

interface RefAttrSpec { attr: string; space: Space; list?: boolean }

const PARTICLE = new Set(['element', 'sequence', 'choice', 'all', 'any', 'group']);
const ATTR_LIKE = new Set(['attribute', 'attributeGroup', 'anyAttribute']);
const GLOBAL_COMPONENTS = new Set(['element', 'complexType', 'simpleType', 'attribute', 'group', 'attributeGroup', 'notation']);
const COMPOSITORS = new Set(['sequence', 'choice', 'all']);
const KNOWN_KINDS = new Set<string>([
  'element', 'attribute', 'complexType', 'simpleType', 'sequence', 'choice', 'all', 'group',
  'attributeGroup', 'import', 'include', 'redefine', 'any', 'anyAttribute', 'complexContent', 'simpleContent',
]);

const NO_CAPS: Caps = {
  rename: false, occurs: false, type: false, remove: false, move: false,
  duplicate: false, addChild: false, addAttribute: false,
};

export class XsdDocument {
  readonly xml: XmlDoc;
  readonly root: XElement;
  readonly byId = new Map<string, XElement>();
  readonly targetNs: string;
  /** prefix used for XSD elements in this file ('' if XSD is the default namespace) */
  readonly xsPrefix: string;
  readonly eol: string;

  private constructor(readonly source: string) {
    this.xml = parseXml(source);
    this.root = this.xml.root;
    if (!(resolveElementNs(this.root) === XSD_NS && this.root.local === 'schema')) {
      throw new XsdError('NOT_XSD', 'The root element is not an XML Schema <schema>.');
    }
    this.xsPrefix = this.root.prefix ?? '';
    this.targetNs = this.root.attrs.find(a => a.name === 'targetNamespace')?.value ?? '';
    this.eol = source.includes('\r\n') ? '\r\n' : '\n';
    this.assignIds(this.root, 'r');
  }

  static parse(source: string): XsdDocument {
    return new XsdDocument(source);
  }

  private assignIds(el: XElement, id: string) {
    el.id = id;
    this.byId.set(id, el);
    el.children.forEach((c, i) => this.assignIds(c, `${id}.${i}`));
  }

  // ---------------------------------------------------------------- helpers

  isXsd(el: XElement, local?: string): boolean {
    return resolveElementNs(el) === XSD_NS && (local === undefined || el.local === local);
  }

  attr(el: XElement, name: string): string | undefined {
    return el.attrs.find(a => a.name === name)?.value;
  }

  nameOf(el: XElement): string {
    return this.attr(el, 'name') ?? this.attr(el, 'ref') ?? `<${el.local}>`;
  }

  xsChildren(el: XElement): XElement[] {
    return el.children.filter(c => this.isXsd(c));
  }

  get(id: string): XElement {
    const el = this.byId.get(id);
    if (!el) throw new XsdError('NODE_NOT_FOUND', `Node ${id} no longer exists.`);
    return el;
  }

  *allElements(el: XElement = this.root): Generator<XElement> {
    yield el;
    for (const c of el.children) yield* this.allElements(c);
  }

  private spaceOf(el: XElement): Space | null {
    if (!this.isXsd(el)) return null;
    switch (el.local) {
      case 'element': return 'element';
      case 'complexType': case 'simpleType': return 'type';
      case 'attribute': return 'attribute';
      case 'group': return 'group';
      case 'attributeGroup': return 'attributeGroup';
      default: return null;
    }
  }

  private refSpecs(el: XElement): RefAttrSpec[] {
    if (!this.isXsd(el)) return [];
    switch (el.local) {
      case 'element': return [
        { attr: 'ref', space: 'element' }, { attr: 'type', space: 'type' },
        { attr: 'substitutionGroup', space: 'element', list: true },
      ];
      case 'attribute': return [{ attr: 'ref', space: 'attribute' }, { attr: 'type', space: 'type' }];
      case 'group': return [{ attr: 'ref', space: 'group' }];
      case 'attributeGroup': return [{ attr: 'ref', space: 'attributeGroup' }];
      case 'extension': case 'restriction': return [{ attr: 'base', space: 'type' }];
      case 'list': return [{ attr: 'itemType', space: 'type' }];
      case 'union': return [{ attr: 'memberTypes', space: 'type', list: true }];
      default: return [];
    }
  }

  /** Global component lookup by symbol space and local name (own target namespace only). */
  findGlobal(space: Space, name: string): XElement | undefined {
    return this.root.children.find(c => this.spaceOf(c) === space && this.attr(c, 'name') === name);
  }

  /**
   * Resolve a QName used in `from` to a global component of this file.
   * Returns 'external' when it belongs to another namespace.
   */
  resolveGlobal(from: XElement, qname: string, space: Space): XElement | 'external' | 'unresolved-prefix' | undefined {
    const r = resolveQName(from, qname);
    if (!r) return undefined;
    if (r.prefix !== null && r.ns === null) return 'unresolved-prefix';
    if ((r.ns ?? '') !== this.targetNs) return 'external';
    return this.findGlobal(space, r.local);
  }

  private tokens(a: XAttr, list: boolean): Array<{ text: string; start: number; end: number }> {
    const raw = this.source.slice(a.valueStart, a.valueEnd);
    const out: Array<{ text: string; start: number; end: number }> = [];
    const re = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
      out.push({ text: m[0], start: a.valueStart + m.index, end: a.valueStart + m.index + m[0].length });
      if (!list) break;
    }
    return out;
  }

  private collectRefs(target: XElement) {
    const space = this.spaceOf(target);
    const name = this.attr(target, 'name');
    const hits: Array<{ el: XElement; attr: XAttr; tok: { text: string; start: number; end: number }; prefix: string | null }> = [];
    if (!space || !name || target.parent !== this.root) return hits;
    for (const el of this.allElements()) {
      for (const spec of this.refSpecs(el)) {
        if (spec.space !== space) continue;
        const a = el.attrs.find(x => x.name === spec.attr);
        if (!a) continue;
        for (const tok of this.tokens(a, !!spec.list)) {
          const r = resolveQName(el, tok.text);
          if (r && (r.ns ?? '') === this.targetNs && r.local === name && !(r.prefix !== null && r.ns === null)) {
            hits.push({ el, attr: a, tok, prefix: r.prefix });
          }
        }
      }
    }
    return hits;
  }

  findReferences(id: string): Reference[] {
    return this.collectRefs(this.get(id)).map(h => ({
      nodeId: h.el.id,
      attr: h.attr.name,
      line: this.lineAt(h.attr.start),
    }));
  }

  lineAt(offset: number): number {
    let line = 1;
    for (let i = this.source.indexOf('\n'); i !== -1 && i < offset; i = this.source.indexOf('\n', i + 1)) line++;
    return line;
  }

  builtinQName(local: string): string {
    return this.xsPrefix ? `${this.xsPrefix}:${local}` : local;
  }

  private xsTag(local: string): string {
    return this.xsPrefix ? `${this.xsPrefix}:${local}` : local;
  }

  sourceOf(id: string): { start: number; end: number; text: string } {
    const el = this.get(id);
    return { start: el.start, end: el.end, text: this.source.slice(el.start, el.end) };
  }

  // ------------------------------------------------------------------- tree

  tree(opts: { expandRefs?: boolean } = {}): TreeNode {
    return this.buildNode(this.root, false, opts.expandRefs ?? true, new Set(), false);
  }

  private kindOf(el: XElement): NodeKind {
    if (el === this.root) return 'schema';
    if (this.isXsd(el) && KNOWN_KINDS.has(el.local)) return el.local as NodeKind;
    return 'other';
  }

  private contentDerivation(ct: XElement): XElement | undefined {
    return this.xsChildren(ct).find(c => c.local === 'complexContent' || c.local === 'simpleContent');
  }

  private anonType(el: XElement, kind: 'complexType' | 'simpleType'): XElement | undefined {
    return this.xsChildren(el).find(c => c.local === kind);
  }

  private compositorOf(ct: XElement): XElement | undefined {
    return this.xsChildren(ct).find(c => COMPOSITORS.has(c.local));
  }

  private buildNode(el: XElement, ro: boolean, expandRefs: boolean, visiting: Set<string>, viaRef: boolean): TreeNode {
    const kind = this.kindOf(el);
    const isGlobal = el.parent === this.root;
    const node: TreeNode = {
      id: el.id, kind, isGlobal, caps: { ...NO_CAPS }, children: [],
      name: this.attr(el, 'name'),
      ref: this.attr(el, 'ref'),
      type: this.attr(el, 'type'),
    };
    if (viaRef) node.viaRef = true;
    const parent = el.parent;
    const parentKind = parent ? this.kindOf(parent) : undefined;

    const childList = (container: XElement, readOnly: boolean) =>
      this.xsChildren(container)
        .filter(c => c.local !== 'annotation')
        .map(c => this.buildNode(c, readOnly, expandRefs, visiting, viaRef));

    switch (kind) {
      case 'schema':
        node.children = childList(el, false);
        node.caps.addChild = true;
        break;

      case 'element': {
        node.min = this.attr(el, 'minOccurs') ?? '1';
        node.max = this.attr(el, 'maxOccurs') ?? '1';
        node.hasDefault = this.attr(el, 'default') !== undefined || this.attr(el, 'fixed') !== undefined;
        const ct = this.anonType(el, 'complexType');
        const st = this.anonType(el, 'simpleType');
        if (ct) { node.anonymousType = 'complex'; node.children = this.childrenOfComplexType(ct, ro, expandRefs, visiting, viaRef); }
        else if (st) node.anonymousType = 'simple';
        if (node.type) {
          const target = this.resolveGlobal(el, node.type, 'type');
          if (target && typeof target !== 'string') {
            node.typeTargetId = target.id;
            if (expandRefs && !ro && this.isXsd(target, 'complexType') && !visiting.has(target.id) && visiting.size < 6) {
              visiting.add(target.id);
              node.children = this.childrenOfComplexType(target, ro, expandRefs, visiting, true);
              visiting.delete(target.id);
            }
          }
        }
        const hasRef = node.ref !== undefined;
        node.caps = {
          rename: !ro && !hasRef && node.name !== undefined,
          occurs: !ro && !isGlobal && !!parentKind && COMPOSITORS.has(parentKind),
          type: !ro && !hasRef && !ct && !st,
          remove: !ro,
          move: !ro,
          duplicate: !ro && !hasRef,
          addChild: !ro && !!ct && !!this.compositorOf(ct),
          addAttribute: !ro && !!ct && !this.contentDerivation(ct),
        };
        if (isGlobal) node.caps.occurs = false;
        break;
      }

      case 'attribute':
        node.use = this.attr(el, 'use') ?? 'optional';
        node.hasDefault = this.attr(el, 'default') !== undefined || this.attr(el, 'fixed') !== undefined;
        node.caps = {
          rename: !ro && node.ref === undefined && node.name !== undefined,
          occurs: false,
          type: !ro && node.ref === undefined && !this.anonType(el, 'simpleType'),
          remove: !ro, move: !ro, duplicate: !ro && node.ref === undefined,
          addChild: false, addAttribute: false,
        };
        if (this.anonType(el, 'simpleType')) node.anonymousType = 'simple';
        break;

      case 'complexType': {
        const deriv = this.contentDerivation(el);
        if (deriv) {
          node.children = [this.buildNode(deriv, true, expandRefs, visiting, viaRef)];
        } else {
          node.children = this.childrenOfComplexType(el, ro, expandRefs, visiting, viaRef);
        }
        node.caps = {
          rename: !ro && isGlobal && !!node.name, occurs: false, type: false,
          remove: !ro && isGlobal, move: !ro && isGlobal, duplicate: !ro && isGlobal,
          addChild: !ro && !deriv && !!this.compositorOf(el),
          addAttribute: !ro && !deriv,
        };
        break;
      }

      case 'simpleType': {
        const r = this.xsChildren(el).find(c => c.local === 'restriction' || c.local === 'list' || c.local === 'union');
        if (r) node.type = this.attr(r, 'base') ?? this.attr(r, 'itemType') ?? this.attr(r, 'memberTypes') ?? r.local;
        node.readOnlyReason = 'Simple type facets are read-only in this version.';
        node.caps = { ...NO_CAPS, rename: !ro && isGlobal && !!node.name, remove: !ro && isGlobal, move: !ro && isGlobal, duplicate: !ro && isGlobal };
        break;
      }

      case 'sequence': case 'choice': case 'all':
        node.min = this.attr(el, 'minOccurs') ?? '1';
        node.max = this.attr(el, 'maxOccurs') ?? '1';
        node.children = childList(el, ro);
        node.caps = {
          ...NO_CAPS,
          occurs: !ro && kind !== 'all',
          remove: !ro, move: !ro, addChild: !ro,
        };
        break;

      case 'complexContent': case 'simpleContent': {
        const d = this.xsChildren(el).find(c => c.local === 'extension' || c.local === 'restriction');
        node.type = d ? this.attr(d, 'base') : undefined;
        node.name = d ? d.local : undefined;
        node.readOnlyReason = `Derivation by ${d?.local ?? 'extension/restriction'} is read-only in this version.`;
        break;
      }

      case 'group': case 'attributeGroup':
        node.readOnlyReason = `<${el.local}> is read-only in this version.`;
        node.caps.remove = !ro && !isGlobal;
        node.caps.move = !ro && !isGlobal;
        break;

      case 'import': case 'include': case 'redefine':
        node.name = this.attr(el, 'namespace') ?? this.attr(el, 'schemaLocation');
        node.readOnlyReason = `<${el.local}> is read-only. Types from other schemas are shown as unresolved names.`;
        break;

      default:
        node.readOnlyReason = `<${el.local}> is not supported for visual editing and is preserved unchanged.`;
        break;
    }
    if (ro) node.caps = { ...NO_CAPS };
    return node;
  }

  private childrenOfComplexType(ct: XElement, ro: boolean, expandRefs: boolean, visiting: Set<string>, viaRef: boolean): TreeNode[] {
    const deriv = this.contentDerivation(ct);
    return this.xsChildren(ct)
      .filter(c => c.local !== 'annotation')
      .map(c => this.buildNode(c, ro || (!!deriv && c !== deriv), expandRefs, visiting, viaRef));
  }

  // ------------------------------------------------------- patch machinery

  private commit(edits: Edit[], message: string, extra: Partial<OpResult> = {}): OpResult {
    const next = applyEdits(this.source, edits);
    let doc: XsdDocument;
    try {
      doc = XsdDocument.parse(next);
    } catch (e) {
      throw new XsdError('PRODUCED_INVALID_XML', `The edit would produce invalid XML (${(e as Error).message}). Nothing was changed.`);
    }
    return { doc, message, warnings: [], ...extra };
  }

  private attrEdits(el: XElement, changes: Array<[string, string | null]>): Edit[] {
    const edits: Edit[] = [];
    let insertAt = el.attrs.length ? el.attrs[el.attrs.length - 1].end : el.nameEnd;
    for (const [name, value] of changes) {
      const a = el.attrs.find(x => x.name === name);
      if (a) {
        if (value === null) edits.push({ start: a.wsStart, end: a.end, text: '' });
        else edits.push({ start: a.valueStart, end: a.valueEnd, text: escapeAttr(value, a.quote) });
      } else if (value !== null) {
        edits.push({ start: insertAt, end: insertAt, text: ` ${name}="${escapeAttr(value, '"')}"` });
      }
    }
    return edits;
  }

  private indentAt(pos: number): string | null {
    if (pos === 0) return '';
    const ls = this.source.lastIndexOf('\n', pos - 1) + 1;
    const ws = this.source.slice(ls, pos);
    return /^[ \t]*$/.test(ws) ? ws : null;
  }

  private indentUnit(): string {
    const rootIndent = this.indentAt(this.root.start) ?? '';
    for (const c of this.root.children) {
      const ind = this.indentAt(c.start);
      if (ind !== null && ind.length > rootIndent.length && ind.startsWith(rootIndent)) return ind.slice(rootIndent.length);
    }
    return '  ';
  }

  /** The full-line range of an element when it sits alone on its lines; otherwise just the element. */
  private blockRange(el: XElement): { start: number; end: number; full: boolean } {
    const ls = el.start === 0 ? 0 : this.source.lastIndexOf('\n', el.start - 1) + 1;
    const leadingOk = /^[ \t]*$/.test(this.source.slice(ls, el.start));
    let i = el.end;
    while (i < this.source.length && (this.source[i] === ' ' || this.source[i] === '\t')) i++;
    let nl = 0;
    if (this.source.startsWith('\r\n', i)) nl = 2;
    else if (this.source[i] === '\n') nl = 1;
    if (leadingOk && nl) return { start: ls, end: i + nl, full: true };
    return { start: el.start, end: el.end, full: false };
  }

  private insertChildEdits(parent: XElement, index: number, nodeXml: string): Edit[] {
    const parentIndent = this.indentAt(parent.start) ?? '';
    const eol = this.eol;
    const kids = parent.children;

    if (parent.selfClosing) {
      let ws = parent.openEnd - 2;
      while (ws > parent.nameEnd && /\s/.test(this.source[ws - 1])) ws--;
      const childIndent = parentIndent + this.indentUnit();
      return [{
        start: ws, end: parent.openEnd,
        text: `>${eol}${childIndent}${nodeXml}${eol}${parentIndent}</${parent.name}>`,
      }];
    }
    if (kids.length === 0) {
      const childIndent = parentIndent + this.indentUnit();
      const between = this.source.slice(parent.openEnd, parent.closeStart);
      const text = `${eol}${childIndent}${nodeXml}${eol}${parentIndent}`;
      return [{ start: parent.openEnd, end: /^\s*$/.test(between) ? parent.closeStart : parent.openEnd, text: /^\s*$/.test(between) ? text : `${eol}${childIndent}${nodeXml}` }];
    }
    const ref = kids[index];
    if (ref) {
      const br = this.blockRange(ref);
      if (br.full) return [{ start: br.start, end: br.start, text: `${this.indentAt(ref.start) ?? ''}${nodeXml}${eol}` }];
      return [{ start: ref.start, end: ref.start, text: nodeXml }];
    }
    const last = kids[kids.length - 1];
    const br = this.blockRange(last);
    if (br.full) return [{ start: br.end, end: br.end, text: `${this.indentAt(last.start) ?? ''}${nodeXml}${eol}` }];
    return [{ start: last.end, end: last.end, text: nodeXml }];
  }

  private uniqueName(parent: XElement, base: string, tag: string): string {
    const taken = new Set(
      parent.children.filter(c => this.isXsd(c) && (tag === '*' || c.local === tag)).map(c => this.attr(c, 'name')),
    );
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
  }

  // ------------------------------------------------------------ operations

  /** Change minOccurs / maxOccurs of an element or sequence/choice. Defaults ("1") are omitted. */
  setOccurs(id: string, min: string, max: string): OpResult {
    const el = this.get(id);
    const node = this.nodeFor(el);
    if (!node.caps.occurs) throw new XsdError('NOT_ALLOWED', 'Occurrence cannot be changed on this node.');
    min = min.trim(); max = max.trim();
    if (!/^\d+$/.test(min)) throw new XsdError('INVALID_OCCURS', 'Minimum must be a whole number (0 or more).');
    if (max !== 'unbounded' && !/^\d+$/.test(max)) throw new XsdError('INVALID_OCCURS', 'Maximum must be a whole number or "unbounded".');
    if (max !== 'unbounded' && Number(max) < 1) throw new XsdError('INVALID_OCCURS', 'Maximum must be 1 or more.');
    if (max !== 'unbounded' && Number(max) < Number(min)) throw new XsdError('INVALID_OCCURS', 'Maximum cannot be smaller than minimum.');
    const min0 = String(Number(min));
    if (el.parent && this.isXsd(el.parent, 'all') && !(['0', '1'].includes(min0) && max === '1')) {
      throw new XsdError('INVALID_OCCURS', 'Children of <all> can only be 0..1 or 1..1.');
    }
    const curMin = this.attr(el, 'minOccurs') ?? '1';
    const curMax = this.attr(el, 'maxOccurs') ?? '1';
    const changes: Array<[string, string | null]> = [];
    if (min0 !== String(Number(curMin))) changes.push(['minOccurs', min0 === '1' ? null : min0]);
    if (max !== curMax) changes.push(['maxOccurs', max === '1' ? null : max]);
    if (!changes.length) return { doc: this, message: 'No change', warnings: [] };
    return this.commit(this.attrEdits(el, changes), `Set occurrence of "${this.nameOf(el)}" to ${min0}..${max === 'unbounded' ? '*' : max}`);
  }

  /** Change use= of an attribute (optional is the default and is omitted). */
  setUse(id: string, use: 'optional' | 'required' | 'prohibited'): OpResult {
    const el = this.get(id);
    if (!this.isXsd(el, 'attribute') || !this.nodeFor(el).caps.remove) throw new XsdError('NOT_ALLOWED', 'Only attributes have a "use" setting.');
    const cur = this.attr(el, 'use') ?? 'optional';
    if (cur === use) return { doc: this, message: 'No change', warnings: [] };
    return this.commit(this.attrEdits(el, [['use', use === 'optional' ? null : use]]), `Set "${this.nameOf(el)}" to ${use}`);
  }

  findNameConflict(el: XElement, newName: string): boolean {
    const parent = el.parent;
    if (!parent) return false;
    const space = this.spaceOf(el);
    return parent.children.some(c => {
      if (c === el || !this.isXsd(c)) return false;
      if (this.attr(c, 'name') !== newName) return false;
      return parent === this.root ? this.spaceOf(c) === space : c.local === el.local;
    });
  }

  renamePreview(id: string): { references: number; isGlobal: boolean } {
    const el = this.get(id);
    return { references: this.collectRefs(el).length, isGlobal: el.parent === this.root };
  }

  rename(id: string, newName: string): OpResult {
    const el = this.get(id);
    const node = this.nodeFor(el);
    if (!node.caps.rename) throw new XsdError('NOT_ALLOWED', node.ref ? 'This is a reference. Rename the element it points to instead.' : 'This node cannot be renamed.');
    newName = newName.trim();
    const nameAttr = el.attrs.find(a => a.name === 'name')!;
    if (newName === nameAttr.value) return { doc: this, message: 'No change', warnings: [] };
    if (!isNCName(newName)) throw new XsdError('INVALID_NAME', `"${newName}" is not a valid XML name. Use letters, digits, "_", "-" or "." and do not start with a digit.`);
    if (this.findNameConflict(el, newName)) throw new XsdError('DUPLICATE_NAME', `"${newName}" already exists in this scope.`);

    const edits: Edit[] = [{ start: nameAttr.valueStart, end: nameAttr.valueEnd, text: escapeAttr(newName, nameAttr.quote) }];
    const hits = el.parent === this.root ? this.collectRefs(el) : [];
    for (const h of hits) {
      edits.push({ start: h.tok.start, end: h.tok.end, text: (h.prefix ? `${h.prefix}:` : '') + newName });
    }
    const warnings = el.parent === this.root
      ? ['References outside this file (other schemas, mappings, flow steps) are not updated.']
      : [];
    return this.commit(
      edits,
      `Renamed "${nameAttr.value}" to "${newName}"${hits.length ? ` (${hits.length} reference${hits.length === 1 ? '' : 's'} updated)` : ''}`,
      { warnings, referencesUpdated: hits.length },
    );
  }

  /** `typeQName` is written exactly as given (use builtinQName() for XSD built-ins). */
  setType(id: string, typeQName: string, opts: { clearDefaultFixed?: boolean } = {}): OpResult {
    const el = this.get(id);
    const node = this.nodeFor(el);
    if (!node.caps.type) throw new XsdError('NOT_ALLOWED', 'The type of this node cannot be changed (it has an inline type or is a reference).');
    typeQName = typeQName.trim();
    const r = resolveQName(el, typeQName);
    if (!r || !isNCName(r.local)) throw new XsdError('INVALID_TYPE', `"${typeQName}" is not a valid type name.`);
    if (r.prefix !== null && r.ns === null) throw new XsdError('INVALID_TYPE', `The prefix "${r.prefix}" is not declared in this schema.`);

    const warnings: string[] = [];
    let builtinLocal: string | null = null;
    if (r.ns === XSD_NS) {
      if (!BUILTIN_TYPES.has(r.local)) throw new XsdError('INVALID_TYPE', `"${r.local}" is not an XML Schema built-in type.`);
      builtinLocal = r.local;
    } else if ((r.ns ?? '') === this.targetNs) {
      if (!this.findGlobal('type', r.local)) throw new XsdError('INVALID_TYPE', `This schema does not define a type named "${r.local}".`);
    } else {
      warnings.push(`Type "${typeQName}" comes from another namespace; make sure it is imported.`);
    }

    const changes: Array<[string, string | null]> = [['type', typeQName]];
    if (builtinLocal) {
      for (const attrName of ['default', 'fixed']) {
        const v = this.attr(el, attrName);
        if (v !== undefined && !isLexicallyValid(builtinLocal, v)) {
          if (opts.clearDefaultFixed) changes.push([attrName, null]);
          else warnings.push(`The ${attrName} value "${v}" is not valid for ${builtinLocal}. Clear it or change it.`);
        }
      }
    }
    return this.commit(this.attrEdits(el, changes), `Changed type of "${this.nameOf(el)}" to ${typeQName}`, { warnings });
  }

  private containerForChildren(el: XElement): XElement | null {
    if (el === this.root || COMPOSITORS.has(el.local)) return el;
    if (this.isXsd(el, 'complexType')) return this.compositorOf(el) ?? null;
    if (this.isXsd(el, 'element')) {
      const ct = this.anonType(el, 'complexType');
      return ct ? this.compositorOf(ct) ?? null : null;
    }
    return null;
  }

  private containerForAttrs(el: XElement): XElement | null {
    let ct: XElement | undefined;
    if (this.isXsd(el, 'complexType')) ct = el;
    else if (this.isXsd(el, 'element')) ct = this.anonType(el, 'complexType');
    return ct && !this.contentDerivation(ct) ? ct : null;
  }

  /**
   * Add a new element. `parentId` may be a sequence/choice/all, the schema root (adds a global
   * element), a complex type, or an element with an inline complex type. `index` is the position
   * among the container's child elements (default: append).
   */
  addElement(parentId: string, index?: number, opts: { name?: string; type?: string } = {}): OpResult {
    const el = this.get(parentId);
    const container = this.containerForChildren(el);
    if (!container) throw new XsdError('NOT_ALLOWED', 'Elements can only be added to a sequence, choice, all, or the schema itself.');
    if (container !== this.root && !this.nodeFor(container).caps.addChild) {
      throw new XsdError('NOT_ALLOWED', 'This container is read-only.');
    }
    const name = opts.name ?? this.uniqueName(container, 'NewElement', 'element');
    if (!isNCName(name)) throw new XsdError('INVALID_NAME', `"${name}" is not a valid XML name.`);
    if (this.xsChildren(container).some(c => c.local === 'element' && this.attr(c, 'name') === name)) {
      throw new XsdError('DUPLICATE_NAME', `"${name}" already exists in this scope.`);
    }
    const type = opts.type ?? this.builtinQName('string');
    const idx = Math.max(0, Math.min(index ?? container.children.length, container.children.length));
    const xml = `<${this.xsTag('element')} name="${escapeAttr(name, '"')}" type="${escapeAttr(type, '"')}"/>`;
    const res = this.commit(this.insertChildEdits(container, idx, xml), `Added element "${name}"`);
    res.newId = `${container.id}.${idx}`;
    return res;
  }

  addAttribute(containerId: string, opts: { name?: string; type?: string } = {}): OpResult {
    const el = this.get(containerId);
    const ct = this.containerForAttrs(el);
    if (!ct) throw new XsdError('NOT_ALLOWED', 'Attributes can only be added to a complex type or an element with an inline complex type (without extension/restriction).');
    const name = opts.name ?? this.uniqueName(ct, 'NewAttribute', 'attribute');
    if (!isNCName(name)) throw new XsdError('INVALID_NAME', `"${name}" is not a valid XML name.`);
    if (this.xsChildren(ct).some(c => c.local === 'attribute' && this.attr(c, 'name') === name)) {
      throw new XsdError('DUPLICATE_NAME', `"${name}" already exists in this scope.`);
    }
    const anyAttr = ct.children.findIndex(c => this.isXsd(c, 'anyAttribute'));
    const idx = anyAttr === -1 ? ct.children.length : anyAttr;
    const type = opts.type ?? this.builtinQName('string');
    const xml = `<${this.xsTag('attribute')} name="${escapeAttr(name, '"')}" type="${escapeAttr(type, '"')}"/>`;
    const res = this.commit(this.insertChildEdits(ct, idx, xml), `Added attribute "${name}"`);
    res.newId = `${ct.id}.${idx}`;
    return res;
  }

  removeNode(id: string): OpResult {
    const el = this.get(id);
    const node = this.nodeFor(el);
    if (!node.caps.remove) throw new XsdError('NOT_ALLOWED', 'This node cannot be removed.');
    const refs = this.collectRefs(el);
    if (refs.length) {
      throw new XsdError('HAS_REFERENCES', `"${this.nameOf(el)}" is used by ${refs.length} reference${refs.length === 1 ? '' : 's'} (e.g. line ${this.lineAt(refs[0].attr.start)}). Remove or change those first.`);
    }
    const br = this.blockRange(el);
    return this.commit([{ start: br.start, end: br.end, text: '' }], `Removed ${el.local} "${this.nameOf(el)}"`);
  }

  private moveClass(el: XElement): string {
    if (el.parent === this.root) return GLOBAL_COMPONENTS.has(el.local) ? 'global' : `fixed:${el.local}`;
    if (PARTICLE.has(el.local)) return 'particle';
    if (ATTR_LIKE.has(el.local)) return 'attr';
    return `fixed:${el.local}`;
  }

  moveNode(id: string, delta: -1 | 1): OpResult {
    const el = this.get(id);
    if (!this.nodeFor(el).caps.move) throw new XsdError('NOT_ALLOWED', 'This node cannot be moved.');
    const sibs = el.parent!.children;
    const cls = this.moveClass(el);
    let i = sibs.indexOf(el) + delta;
    while (i >= 0 && i < sibs.length && (!this.isXsd(sibs[i]) || sibs[i].local === 'annotation')) i += delta;
    if (i < 0 || i >= sibs.length || this.moveClass(sibs[i]) !== cls) return { doc: this, message: 'No change', warnings: [] };
    const other = sibs[i];
    const [a, b] = delta < 0 ? [other, el] : [el, other];
    const ra = this.blockRange(a);
    const rb = this.blockRange(b);
    if (!ra.full || !rb.full) throw new XsdError('UNSUPPORTED_LAYOUT', 'These nodes share a line with other content. Use "Edit in XML" to reorder them.');
    const ta = this.source.slice(ra.start, ra.end);
    const tb = this.source.slice(rb.start, rb.end);
    const res = this.commit(
      [{ start: ra.start, end: ra.end, text: tb }, { start: rb.start, end: rb.end, text: ta }],
      `Moved "${this.nameOf(el)}" ${delta < 0 ? 'up' : 'down'}`,
    );
    res.newId = other.id;
    return res;
  }

  duplicateNode(id: string): OpResult {
    const el = this.get(id);
    if (!this.nodeFor(el).caps.duplicate) throw new XsdError('NOT_ALLOWED', 'This node cannot be duplicated.');
    const br = this.blockRange(el);
    if (!br.full) throw new XsdError('UNSUPPORTED_LAYOUT', 'This node shares a line with other content. Use "Edit in XML" to copy it.');
    const nameAttr = el.attrs.find(a => a.name === 'name')!;
    const base = `${nameAttr.value}Copy`;
    const taken = new Set(el.parent!.children.map(c => this.attr(c, 'name')));
    let newName = base;
    for (let n = 2; taken.has(newName); n++) newName = `${base}${n}`;
    const copy = this.source.slice(el.start, nameAttr.valueStart) + escapeAttr(newName, nameAttr.quote) + this.source.slice(nameAttr.valueEnd, el.end);
    const indent = this.indentAt(el.start) ?? '';
    const res = this.commit([{ start: br.end, end: br.end, text: `${indent}${copy}${this.eol}` }], `Duplicated "${nameAttr.value}" as "${newName}"`);
    res.newId = `${el.parent!.id}.${el.parent!.children.indexOf(el) + 1}`;
    return res;
  }

  /** Replace the whole document text (used by the "Edit in XML" escape hatch). */
  static fromText(text: string): XsdDocument {
    return XsdDocument.parse(text);
  }

  private nodeFor(el: XElement): TreeNode {
    // Build only the node itself (children are not needed for capability checks).
    const ro = this.hasReadOnlyAncestor(el);
    return this.buildNode(el, ro, false, new Set(), false);
  }

  private hasReadOnlyAncestor(el: XElement): boolean {
    for (let p = el.parent; p; p = p.parent) {
      if (!this.isXsd(p)) return true;
      if (['complexContent', 'simpleContent', 'simpleType', 'group', 'attributeGroup', 'redefine'].includes(p.local) && p !== el) return true;
    }
    return false;
  }
}
