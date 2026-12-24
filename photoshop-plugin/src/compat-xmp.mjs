// Photoshop 24 has XMPMetadataAsUTF8 but no uxp.xmp. Update the one
// simple string property used by the panel, preserving the rest of the packet.
const rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const empty = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="' + rdf + '"></rdf:RDF></x:xmpmeta>';
const entities = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decode = value => value.replace(/&(lt|gt|amp|quot|apos|#x[\da-f]+|#\d+);/giu, (_, name) =>
  entities[name] ?? String.fromCodePoint(name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1))));
const encode = value => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")
  .replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");

function locate(source, ns, property) {
  const declarations = /xmlns:([a-z_][\w.-]*)\s*=\s*(["'])(.*?)\2/giu;
  let declaration;
  while ((declaration = declarations.exec(source))) {
    if (declaration[3] !== ns) continue;
    const name = declaration[1].replace(/\./gu, "\\.") + ":" + property;
    const element = new RegExp("(<" + name + "\\s*>)([^<]*)</" + name + "\\s*>", "u").exec(source);
    const attr = new RegExp("(\\s" + name + "\\s*=\\s*([\"']))(.*?)\\2", "su").exec(source);
    const match = element ?? attr;
    if (match) return { start: match.index + match[1].length, text: element ? element[2] : attr[3] };
  }
}

export class SimpleXmp {
  constructor(raw) { this.raw = raw?.trim() ? raw : empty; }
  getProperty(ns, key) {
    const found = locate(this.raw, ns, key);
    if (found) return { value: decode(found.text) };
  }
  setProperty(ns, key, value) {
    const found = locate(this.raw, ns, key);
    if (found) {
      this.raw = this.raw.slice(0, found.start) + encode(value) + this.raw.slice(found.start + found.text.length);
      return;
    }
    this.raw = this.raw.replace(/(<rdf:RDF\b[^<>]*?)\/\s*>/u, "$1></rdf:RDF>");
    const end = /<\/rdf:RDF\s*>/u.exec(this.raw);
    if (!end || !this.raw.includes(rdf)) {
      throw new Error("Неподдерживаемая структура XMP. Исходные метаданные сохранены.");
    }
    const description = '<rdf:Description rdf:about="" xmlns:ilinocr="' + ns + '"><ilinocr:' + key +
      '>' + encode(value) + '</ilinocr:' + key + '></rdf:Description>';
    this.raw = this.raw.slice(0, end.index) + description + this.raw.slice(end.index);
  }
  serialize() { return this.raw; }
}
