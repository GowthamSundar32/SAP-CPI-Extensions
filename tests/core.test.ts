import { describe, it, expect } from 'vitest';
import { XsdDocument, XsdError } from '../src/core/xsd-model';
import { parseXml, XmlSyntaxError } from '../src/core/xml-scan';
import { validate, hasErrors } from '../src/core/validate';
import { ORDER_XSD, TABS_CRLF_XSD, DEFAULT_NS_XSD } from './fixtures';

const find = (doc: XsdDocument, pred: (el: any) => boolean) => {
  for (const el of doc.allElements()) if (pred(el)) return el;
  throw new Error('not found');
};
const byName = (doc: XsdDocument, local: string, name: string) =>
  find(doc, el => el.local === local && doc.attr(el, 'name') === name);

/** Lines that differ between two texts (order-preserving, same line count assumed unless noted). */
const changedLines = (a: string, b: string) => {
  const A = a.split('\n'), B = b.split('\n');
  const out: string[] = [];
  for (let i = 0; i < Math.max(A.length, B.length); i++) if (A[i] !== B[i]) out.push(`${i + 1}`);
  return out;
};

describe('xml scanner', () => {
  it('records exact offsets', () => {
    const t = '<a x="1"><b/></a>';
    const d = parseXml(t);
    expect(t.slice(d.root.start, d.root.end)).toBe(t);
    const attr = d.root.attrs[0];
    expect(t.slice(attr.valueStart, attr.valueEnd)).toBe('1');
    expect(t.slice(d.root.children[0].start, d.root.children[0].end)).toBe('<b/>');
  });
  it('reports syntax errors with position', () => {
    expect(() => parseXml('<a>\n<b></a>')).toThrow(XmlSyntaxError);
    try { parseXml('<a>\n<b></a>'); } catch (e: any) { expect(e.line).toBe(2); }
  });
  it('handles comments, CDATA, PIs, DOCTYPE and entities', () => {
    const d = parseXml('<?xml version="1.0"?><!DOCTYPE a [<!ENTITY e "x">]><!-- <fake/> --><a t="&lt;&amp;"><![CDATA[<x>]]></a>');
    expect(d.root.attrs[0].value).toBe('<&');
  });
  it('rejects non-XSD roots', () => {
    expect(() => XsdDocument.parse('<root/>')).toThrow(XsdError);
  });
});

describe('round-trip fidelity (RT-1)', () => {
  it.each([ORDER_XSD, TABS_CRLF_XSD, DEFAULT_NS_XSD])('no-op keeps bytes identical', src => {
    expect(XsdDocument.parse(src).source).toBe(src);
  });
  it('setOccurs to the existing value changes nothing', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const el = byName(d, 'element', 'OrderId');
    expect(d.setOccurs(el.id, '1', '1').doc.source).toBe(ORDER_XSD);
  });
});

describe('occurrence', () => {
  it('changes only the touched line and omits defaults (RT-2, FR-22)', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const email = byName(d, 'element', 'Email');
    const r = d.setOccurs(email.id, '1', '1');
    expect(r.doc.source).toContain('<xs:element name="Email" type="xs:string"/>');
    expect(changedLines(ORDER_XSD, r.doc.source)).toHaveLength(1);
    expect(r.doc.source).toContain('<!-- keep me -->');
  });
  it('adds maxOccurs=unbounded and keeps existing minOccurs', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const cust = byName(d, 'element', 'Customer');
    const r = d.setOccurs(cust.id, '0', 'unbounded');
    expect(r.doc.source).toContain('<xs:element name="Customer" type="tns:CustomerType" minOccurs="0" maxOccurs="unbounded"/>');
  });
  it('rejects invalid input', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const id = byName(d, 'element', 'Customer').id;
    expect(() => d.setOccurs(id, '3', '2')).toThrow(/smaller/);
    expect(() => d.setOccurs(id, 'x', '1')).toThrow(XsdError);
    expect(() => d.setOccurs(id, '0', '0')).toThrow(XsdError);
  });
  it('is not allowed on global elements', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    expect(() => d.setOccurs(byName(d, 'element', 'Order').id, '0', '1')).toThrow(/cannot be changed/);
  });
  it('sets use on attributes', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const v = byName(d, 'attribute', 'version');
    expect(d.setUse(v.id, 'required').doc.source).toContain('<xs:attribute name="version" type="xs:string" use="required"/>');
    const line = byName(d, 'attribute', 'line');
    expect(d.setUse(line.id, 'optional').doc.source).toContain('<xs:attribute name="line" type="xs:int"/>');
  });
});

describe('rename', () => {
  it('renames a local element only', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const r = d.rename(byName(d, 'element', 'OrderId').id, 'OrderID');
    expect(r.doc.source).toContain('name="OrderID"');
    expect(changedLines(ORDER_XSD, r.doc.source)).toHaveLength(1);
  });
  it('global type rename updates every type= reference, including prefixes', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const ct = byName(d, 'complexType', 'CustomerType');
    expect(d.findReferences(ct.id)).toHaveLength(2);
    const r = d.rename(ct.id, 'Party');
    expect(r.referencesUpdated).toBe(2);
    expect(r.doc.source).toContain('<xs:complexType name="Party">');
    expect(r.doc.source).toContain('type="tns:Party" minOccurs="0"');
    expect(r.doc.source).toContain('<xs:element name="Ack" type="tns:Party"/>');
    expect(r.doc.source).not.toContain('CustomerType');
    expect(validate(r.doc).filter(i => i.level === 'error')).toEqual([]);
  });
  it('does not touch a same-named reference in another namespace', () => {
    const src = ORDER_XSD.replace('type="tns:CustomerType" minOccurs="0"', 'type="o:CustomerType" minOccurs="0"')
      .replace('<xs:element name="Order"', '<xs:element xmlns:o="urn:other" name="Order"');
    // o: only declared on Order, so Customer's o: prefix is undeclared -> no resolution, untouched
    const d = XsdDocument.parse(src.replace('xmlns:tns=', 'xmlns:o="urn:other" xmlns:tns='));
    const r = d.rename(byName(d, 'complexType', 'CustomerType').id, 'Party');
    expect(r.doc.source).toContain('type="o:CustomerType"');
    expect(r.referencesUpdated).toBe(1);
  });
  it('global element rename updates ref=', () => {
    const src = ORDER_XSD.replace('<xs:element name="OrderId" type="xs:string"/>', '<xs:element ref="tns:Ack"/>');
    const d = XsdDocument.parse(src);
    const r = d.rename(byName(d, 'element', 'Ack').id, 'Acknowledgement');
    expect(r.doc.source).toContain('<xs:element ref="tns:Acknowledgement"/>');
  });
  it('validates names and duplicates', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const id = byName(d, 'element', 'OrderId').id;
    expect(() => d.rename(id, '1bad')).toThrow(/valid XML name/);
    expect(() => d.rename(id, 'has space')).toThrow(XsdError);
    expect(() => d.rename(id, 'Customer')).toThrow(/already exists/);
    expect(() => d.rename(byName(d, 'complexType', 'CustomerType').id, 'OrderType')).toThrow(/already exists/);
  });
  it('allows a global element and a type to share a name', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    expect(() => d.rename(byName(d, 'element', 'Ack').id, 'CustomerType')).not.toThrow();
  });
  it('blocks renaming a ref', () => {
    const d = XsdDocument.parse(ORDER_XSD.replace('<xs:element name="OrderId" type="xs:string"/>', '<xs:element ref="tns:Ack"/>'));
    const el = find(d, e => d.attr(e, 'ref') === 'tns:Ack');
    expect(() => d.rename(el.id, 'X')).toThrow(/reference/);
  });
});

describe('type change', () => {
  it('sets a built-in type using the file prefix', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const r = d.setType(byName(d, 'element', 'OrderId').id, d.builtinQName('integer'));
    expect(r.doc.source).toContain('<xs:element name="OrderId" type="xs:integer"/>');
  });
  it('adds a type attribute when none exists, and warns about invalid defaults', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const qty = byName(d, 'element', 'Qty');
    const r = d.setType(qty.id, 'xs:date');
    expect(r.warnings.join()).toMatch(/default value "1" is not valid for date/);
    const cleared = d.setType(qty.id, 'xs:date', { clearDefaultFixed: true });
    expect(cleared.doc.source).toContain('<xs:element name="Qty" type="xs:date"/>');
  });
  it('rejects unknown built-ins, undeclared prefixes and unknown local types', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const id = byName(d, 'element', 'OrderId').id;
    expect(() => d.setType(id, 'xs:strng')).toThrow(/built-in/);
    expect(() => d.setType(id, 'zz:Thing')).toThrow(/not declared/);
    expect(() => d.setType(id, 'tns:Nope')).toThrow(/does not define/);
    expect(d.setType(id, 'tns:CustomerType').doc.source).toContain('name="OrderId" type="tns:CustomerType"');
  });
  it('is disabled for inline-typed elements', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    expect(() => d.setType(byName(d, 'element', 'Item').id, 'xs:string')).toThrow(XsdError);
  });
  it('uses unprefixed built-ins when XSD is the default namespace', () => {
    const d = XsdDocument.parse(DEFAULT_NS_XSD);
    expect(d.builtinQName('string')).toBe('string');
  });
});

describe('add / remove', () => {
  it('adds an element at the end with matching indentation', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const seq = find(d, e => e.local === 'sequence' && e.parent && d.attr(e.parent, 'name') === 'CustomerType');
    const r = d.addElement(seq.id);
    expect(r.doc.source).toContain('      <xs:element name="Email" type="xs:string" minOccurs="0"/>\n      <xs:element name="NewElement" type="xs:string"/>\n    </xs:sequence>');
    expect(r.newId).toBeTruthy();
    expect(r.doc.nameOf(r.doc.get(r.newId!))).toBe('NewElement');
  });
  it('adds at a position and keeps names unique', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const seq = find(d, e => e.local === 'sequence' && e.parent && d.attr(e.parent, 'name') === 'CustomerType');
    const r1 = d.addElement(seq.id, 0, { name: 'First' });
    expect(r1.doc.source.indexOf('name="First"')).toBeLessThan(r1.doc.source.indexOf('name="Name"'));
    const a = d.addElement(seq.id);
    const b = a.doc.addElement(seq.id);
    expect(b.doc.source).toContain('name="NewElement2"');
  });
  it('respects tabs and CRLF', () => {
    const d = XsdDocument.parse(TABS_CRLF_XSD);
    const seq = find(d, e => e.local === 'sequence');
    const r = d.addElement(seq.id, 1, { name: 'Mid' });
    expect(r.doc.source).toContain('\t\t\t\t<xsd:element name="A" type="xsd:string"/>\r\n\t\t\t\t<xsd:element name="Mid" type="xsd:string"/>\r\n\t\t\t\t<xsd:element name="B"');
    expect(r.doc.source.replace(/\r\n/g, '').includes('\n')).toBe(false);
  });
  it('expands a self-closing parent', () => {
    const d = XsdDocument.parse(DEFAULT_NS_XSD);
    const seq = find(d, e => e.local === 'sequence');
    const r = d.addElement(seq.id, undefined, { name: 'X' });
    expect(r.doc.source).toContain('<sequence>\n      <element name="X" type="string"/>\n    </sequence>');
  });
  it('adds a global element to the schema', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const r = d.addElement(d.root.id);
    expect(r.doc.source).toContain('<xs:element name="NewElement" type="xs:string"/>\n</xs:schema>');
  });
  it('adds an attribute to a complex type, after existing ones', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const r = d.addAttribute(byName(d, 'complexType', 'OrderType').id, { name: 'currency' });
    expect(r.doc.source).toContain('<xs:attribute name="version" type="xs:string"/>\n    <xs:attribute name="currency" type="xs:string"/>');
    const viaEl = d.addAttribute(byName(d, 'element', 'Item').id);
    expect(viaEl.doc.source).toContain('NewAttribute');
  });
  it('removes a node together with its whole line', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const r = d.removeNode(byName(d, 'element', 'Email').id);
    expect(r.doc.source).toBe(ORDER_XSD.replace('      <xs:element name="Email" type="xs:string" minOccurs="0"/>\n', ''));
  });
  it('blocks removal of referenced globals', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    expect(() => d.removeNode(byName(d, 'complexType', 'CustomerType').id)).toThrow(/used by 2 references/);
    expect(d.removeNode(byName(d, 'element', 'Ack').id).doc.source).not.toContain('"Ack"');
  });
  it('add then remove restores the original bytes', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const seq = find(d, e => e.local === 'sequence' && e.parent && d.attr(e.parent, 'name') === 'CustomerType');
    const added = d.addElement(seq.id);
    expect(added.doc.removeNode(added.newId!).doc.source).toBe(ORDER_XSD);
  });
});

describe('move / duplicate', () => {
  it('moves up and down, then back', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const email = byName(d, 'element', 'Email');
    const up = d.moveNode(email.id, -1);
    expect(up.doc.source.indexOf('"Email"')).toBeLessThan(up.doc.source.indexOf('"Name"'));
    const back = up.doc.moveNode(byName(up.doc, 'element', 'Email').id, 1);
    expect(back.doc.source).toBe(ORDER_XSD);
  });
  it('is a no-op at the edges and never crosses attributes/particles', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    expect(d.moveNode(byName(d, 'element', 'OrderId').id, -1).doc.source).toBe(ORDER_XSD);
    expect(d.moveNode(byName(d, 'attribute', 'version').id, -1).doc.source).toBe(ORDER_XSD);
  });
  it('duplicates with a unique name', () => {
    const d = XsdDocument.parse(ORDER_XSD);
    const r = d.duplicateNode(byName(d, 'element', 'Name').id);
    expect(r.doc.source).toContain('<xs:element name="NameCopy" type="xs:string"/>');
    expect(r.doc.nameOf(r.doc.get(r.newId!))).toBe('NameCopy');
  });
});

describe('validation', () => {
  it('clean schema has no errors', () => {
    expect(hasErrors(validate(XsdDocument.parse(ORDER_XSD)))).toBe(false);
  });
  it('flags dangling type, bad occurs, duplicates and ref+type', () => {
    const bad = ORDER_XSD
      .replace('type="tns:CustomerType" minOccurs="0"', 'type="tns:Missing" minOccurs="5" maxOccurs="2"')
      .replace('<xs:element name="OrderId" type="xs:string"/>', '<xs:element name="OrderId" type="xs:string"/><xs:element name="OrderId" type="xs:string"/><xs:element ref="tns:Ack" type="xs:string"/>');
    const msgs = validate(XsdDocument.parse(bad)).map(i => i.message).join('|');
    expect(msgs).toMatch(/does not match any type/);
    expect(msgs).toMatch(/smaller than minOccurs/);
    expect(msgs).toMatch(/Duplicate element "OrderId"/);
    expect(msgs).toMatch(/both ref and type/);
  });
  it('warns on unused types and foreign namespaces', () => {
    const src = ORDER_XSD.replace('<xs:element name="Ack" type="tns:CustomerType"/>', '<xs:element name="Ack" type="x:Other" xmlns:x="urn:x"/>');
    const issues = validate(XsdDocument.parse(src));
    expect(issues.some(i => i.level === 'warning' && /another namespace/.test(i.message))).toBe(true);
    expect(issues.some(i => i.level === 'warning' && /not used/.test(i.message))).toBe(false);
  });
});

describe('tree', () => {
  it('exposes structure, occurrence and capabilities', () => {
    const t = XsdDocument.parse(ORDER_XSD).tree();
    expect(t.kind).toBe('schema');
    const order = t.children.find(c => c.name === 'Order')!;
    expect(order.typeTargetId).toBeTruthy();
    expect(order.children[0].kind).toBe('sequence'); // inlined from OrderType
    const orderId = order.children[0].children[0];
    expect(orderId).toMatchObject({ name: 'OrderId', min: '1', max: '1', viaRef: true });
    expect(orderId.caps.occurs).toBe(true);
    expect(order.caps.occurs).toBe(false);
  });
  it('marks derivations read-only', () => {
    const src = ORDER_XSD.replace('<xs:complexType name="CustomerType">\n    <xs:sequence>',
      '<xs:complexType name="CustomerType"><xs:complexContent><xs:extension base="tns:OrderType"><xs:sequence>')
      .replace('</xs:sequence>\n  </xs:complexType>\n\n  <xs:element name="Ack"', '</xs:sequence></xs:extension></xs:complexContent></xs:complexType>\n\n  <xs:element name="Ack"');
    const t = XsdDocument.parse(src).tree({ expandRefs: false });
    const ct = t.children.find(c => c.name === 'CustomerType')!;
    expect(ct.children[0].kind).toBe('complexContent');
    expect(ct.children[0].readOnlyReason).toMatch(/read-only/);
    expect(ct.caps.addAttribute).toBe(false);
  });
});

describe('randomized operation sequences', () => {
  // Small seeded PRNG so failures are reproducible.
  const rng = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;

  it.each([1, 2, 3, 4, 5])('seed %i: every step yields parseable XML with no validation errors', seed => {
    const rand = rng(seed);
    let doc = XsdDocument.parse(ORDER_XSD);
    let applied = 0;
    for (let step = 0; step < 60; step++) {
      const before = doc.source;
      const nodes = [...doc.allElements()].filter(e => doc.isXsd(e) && e !== doc.root);
      const el = nodes[Math.floor(rand() * nodes.length)];
      try {
        switch (Math.floor(rand() * 7)) {
          case 0: doc = doc.setOccurs(el.id, String(Math.floor(rand() * 2)), rand() < 0.5 ? 'unbounded' : '3').doc; break;
          case 1: doc = doc.rename(el.id, `N${Math.floor(rand() * 1000)}`).doc; break;
          case 2: doc = doc.addElement(el.id).doc; break;
          case 3: doc = doc.removeNode(el.id).doc; break;
          case 4: doc = doc.moveNode(el.id, rand() < 0.5 ? -1 : 1).doc; break;
          case 5: doc = doc.setType(el.id, 'xs:decimal', { clearDefaultFixed: true }).doc; break;
          case 6: doc = doc.duplicateNode(el.id).doc; break;
        }
      } catch (e) {
        // Refusals are fine; producing invalid XML never is.
        expect(e).toBeInstanceOf(XsdError);
        expect((e as XsdError).code).not.toBe('PRODUCED_INVALID_XML');
      }
      if (doc.source !== before) applied++;
      expect(() => XsdDocument.parse(doc.source)).not.toThrow();
      expect(validate(doc).filter(i => i.level === 'error')).toEqual([]);
    }
    expect(applied).toBeGreaterThan(15); // the test must actually exercise edits
    expect(doc.source).toContain('<!-- Order schema -->');
  });
});
