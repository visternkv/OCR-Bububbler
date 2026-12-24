import { strict as assert } from "node:assert";
import { SimpleXmp } from "../photoshop-plugin/src/compat-xmp.mjs";

const ns = "https://ilin.imperium.ai/photoshop/ocr/1.0/";
const key = "numbering";
const rdf = '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"';
const payload = JSON.stringify({ original: '소름 끼친다. <&> "тест" \'&quot;\n№10' });
for (const input of [
  "", rdf + "/>",
  rdf + '><rdf:Description xmlns:custom="' + ns + '" custom:numbering="{&quot;x&quot;:1}" /></rdf:RDF>',
  rdf + '><rdf:Description xmlns:custom="' + ns + '"><custom:numbering>{&#x22;x&#34;:1}</custom:numbering></rdf:Description></rdf:RDF>',
]) {
  const packet = new SimpleXmp(input);
  if (input.includes("custom")) assert.equal(packet.getProperty(ns,key).value,'{"x":1}');
  packet.setProperty(ns,key,payload);
  const saved=packet.serialize();
  assert.equal(new SimpleXmp(saved).getProperty(ns,key).value,payload);
  packet.setProperty(ns,key,payload);
  assert.equal(packet.serialize(),saved);
}
const invalid=new SimpleXmp("<other/>");
assert.throws(()=>invalid.setProperty(ns,key,payload));
assert.equal(invalid.serialize(),"<other/>");
console.log("PASS: Photoshop 24 XMP, empty packet, attributes, elements, escaped text, and unsupported metadata");
