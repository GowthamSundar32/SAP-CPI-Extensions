import { XsdDocument, XSD_NS } from './xsd-model';
import { isNCName } from './builtins';
import { resolveQName } from './xml-scan';

export interface Issue {
  level: 'error' | 'warning';
  nodeId?: string;
  line?: number;
  message: string;
}

/**
 * Light structural checks. This is NOT a full XSD validator, and the UI says so.
 */
export function validate(doc: XsdDocument): Issue[] {
  const issues: Issue[] = [];
  const add = (level: Issue['level'], el: { id: string; start: number } | null, message: string) =>
    issues.push({ level, nodeId: el?.id, line: el ? doc.lineAt(el.start) : undefined, message });

  const usedTypes = new Set<string>();
  const globalNames = new Map<string, string>();

  for (const el of doc.allElements()) {
    if (!doc.isXsd(el)) continue;
    const name = doc.attr(el, 'name');

    if (name !== undefined && !isNCName(name)) add('error', el, `"${name}" is not a valid XML name.`);

    if (['element', 'attribute'].includes(el.local) && doc.attr(el, 'ref') !== undefined) {
      if (doc.attr(el, 'type') !== undefined) add('error', el, `<${el.local}> cannot have both ref and type.`);
      if (name !== undefined) add('error', el, `<${el.local}> cannot have both ref and name.`);
    }

    // occurrence
    const min = doc.attr(el, 'minOccurs');
    const max = doc.attr(el, 'maxOccurs');
    if (min !== undefined && !/^\d+$/.test(min)) add('error', el, `minOccurs "${min}" is not a whole number.`);
    if (max !== undefined && max !== 'unbounded' && !/^\d+$/.test(max)) add('error', el, `maxOccurs "${max}" is not valid.`);
    if (min !== undefined && max !== undefined && /^\d+$/.test(min) && /^\d+$/.test(max) && Number(max) < Number(min)) {
      add('error', el, `maxOccurs (${max}) is smaller than minOccurs (${min}).`);
    }

    // duplicate names
    if (name !== undefined && el.parent) {
      if (el.parent === doc.root) {
        const space = el.local === 'complexType' || el.local === 'simpleType' ? 'type' : el.local;
        const key = `${space}:${name}`;
        if (globalNames.has(key)) add('error', el, `Duplicate global ${space} "${name}" (also at line ${globalNames.get(key)}).`);
        else globalNames.set(key, String(doc.lineAt(el.start)));
      } else if (['element', 'attribute'].includes(el.local)) {
        const dup = el.parent.children.some(c => c !== el && c.start < el.start && doc.isXsd(c, el.local) && doc.attr(c, 'name') === name);
        if (dup) add('error', el, `Duplicate ${el.local} "${name}" in the same scope.`);
      }
    }

    // reference resolution
    const checks: Array<[string, 'type' | 'element' | 'attribute' | 'group' | 'attributeGroup']> = [];
    if (el.local === 'element') checks.push(['type', 'type'], ['ref', 'element']);
    else if (el.local === 'attribute') checks.push(['type', 'type'], ['ref', 'attribute']);
    else if (el.local === 'group') checks.push(['ref', 'group']);
    else if (el.local === 'attributeGroup') checks.push(['ref', 'attributeGroup']);
    else if (el.local === 'extension' || el.local === 'restriction') checks.push(['base', 'type']);
    for (const [attr, space] of checks) {
      const v = doc.attr(el, attr);
      if (v === undefined) continue;
      const r = resolveQName(el, v);
      if (!r) { add('error', el, `${attr} is empty.`); continue; }
      if (r.prefix !== null && r.ns === null) { add('error', el, `Prefix "${r.prefix}" in ${attr}="${v}" is not declared.`); continue; }
      if (r.ns === XSD_NS) continue;
      if ((r.ns ?? '') === doc.targetNs) {
        const target = doc.findGlobal(space, r.local);
        if (!target) add('error', el, `${attr}="${v}" does not match any ${space === 'type' ? 'type' : space} in this schema.`);
        else if (space === 'type') usedTypes.add(r.local);
      } else {
        add('warning', el, `${attr}="${v}" is from another namespace. Make sure it is imported.`);
      }
    }
  }

  for (const el of doc.root.children) {
    if ((el.local === 'complexType' || el.local === 'simpleType') && doc.isXsd(el)) {
      const n = doc.attr(el, 'name');
      if (n && !usedTypes.has(n) && doc.findReferences(el.id).length === 0) {
        add('warning', el, `Type "${n}" is not used in this schema.`);
      }
    }
  }
  return issues;
}

export const hasErrors = (issues: Issue[]) => issues.some(i => i.level === 'error');
