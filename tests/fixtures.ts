export const ORDER_XSD = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Order schema -->
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"
           xmlns:tns="urn:example:order"
           targetNamespace="urn:example:order"
           elementFormDefault="qualified">

  <xs:element name="Order" type="tns:OrderType"/>

  <xs:complexType name="OrderType">
    <!-- keep me -->
    <xs:sequence>
      <xs:element name="OrderId" type="xs:string"/>
      <xs:element name="Customer" type="tns:CustomerType" minOccurs="0"/>
      <xs:element name="Item" maxOccurs="unbounded">
        <xs:complexType>
          <xs:sequence>
            <xs:element name="Sku" type="xs:string"/>
            <xs:element name="Qty" type="xs:int" default="1"/>
          </xs:sequence>
          <xs:attribute name="line" type="xs:int" use="required"/>
        </xs:complexType>
      </xs:element>
    </xs:sequence>
    <xs:attribute name="version" type="xs:string"/>
  </xs:complexType>

  <xs:complexType name="CustomerType">
    <xs:sequence>
      <xs:element name="Name" type="xs:string"/>
      <xs:element name="Email" type="xs:string" minOccurs="0"/>
    </xs:sequence>
  </xs:complexType>

  <xs:element name="Ack" type="tns:CustomerType"/>
</xs:schema>
`;

export const TABS_CRLF_XSD =
  '<?xml version="1.0"?>\r\n<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema">\r\n' +
  '\t<xsd:element name="Root">\r\n\t\t<xsd:complexType>\r\n\t\t\t<xsd:sequence>\r\n' +
  '\t\t\t\t<xsd:element name="A" type="xsd:string"/>\r\n\t\t\t\t<xsd:element name="B" type="xsd:string"/>\r\n' +
  '\t\t\t</xsd:sequence>\r\n\t\t</xsd:complexType>\r\n\t</xsd:element>\r\n</xsd:schema>\r\n';

export const DEFAULT_NS_XSD = `<schema xmlns="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:d" xmlns:d="urn:d">
  <element name="Root" type="d:T"/>
  <complexType name="T">
    <sequence/>
  </complexType>
</schema>`;
