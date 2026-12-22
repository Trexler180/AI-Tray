// Just enough of a DOM to run morph.js in Node: elements with attributes and
// children, and a parser for markup as plain as the screens are written in. It
// is not a browser and doesn't try to be; the point is which elements morph
// keeps, moves and drops, and that much is the same everywhere.

class Item {
  parentNode = null;
  childNodes = [];
  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get nextSibling() {
    const around = this.parentNode?.childNodes ?? [];
    return around[around.indexOf(this) + 1] ?? null;
  }
  insertBefore(node, before) {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    if (at < 0) throw new Error("insertBefore: not a child of this");
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at < 0) throw new Error("removeChild: not a child of this");
    this.childNodes.splice(at, 1);
    node.parentNode = null;
    return node;
  }
}

class Text extends Item {
  constructor(value, type = 3) {
    super(type, type === 3 ? "#text" : "#comment");
    this.nodeValue = value;
  }
}

class Element extends Item {
  #attributes = new Map();
  constructor(name) {
    super(1, name.toUpperCase());
  }
  get attributes() {
    return [...this.#attributes].map(([name, value]) => ({ name, value }));
  }
  getAttribute = (name) => this.#attributes.get(name) ?? null;
  hasAttribute = (name) => this.#attributes.has(name);
  setAttribute = (name, value) => void this.#attributes.set(name, String(value));
  removeAttribute = (name) => void this.#attributes.delete(name);
  get id() {
    return this.getAttribute("id") ?? "";
  }
  get type() {
    return this.getAttribute("type") ?? "text";
  }
  get classList() {
    return (this.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  }
  set innerHTML(html) {
    this.childNodes = [];
    this.content ??= this.nodeName === "TEMPLATE" ? new Item(11, "#document-fragment") : undefined;
    parse(html, this.content ?? this);
  }
}

const VOID = new Set(["input", "br", "hr", "img"]);

function parse(html, into) {
  const open = [into];
  const add = (node) => open.at(-1).insertBefore(node, null);
  for (const [token] of html.matchAll(/<!--[\s\S]*?-->|<\/?[a-z][^>]*>|[^<]+/gi)) {
    if (token.startsWith("<!--")) add(new Text(token.slice(4, -3), 8));
    else if (token.startsWith("</")) {
      const closing = token.slice(2, -1).trim().toUpperCase();
      const opened = open.pop();
      if (opened === into || opened.nodeName !== closing)
        throw new Error(`</${closing}> closes <${opened === into ? "nothing" : opened.nodeName}>`);
    } else if (token.startsWith("<")) {
      const [, name, rest, closed] = token.match(/^<([^\s/>]+)([\s\S]*?)(\/?)>$/);
      const el = add(new Element(name));
      for (const [, attribute, value] of rest.matchAll(/([^\s=]+)(?:="([^"]*)")?/g))
        el.setAttribute(attribute, value ?? "");
      if (name === "input") {
        el.checked = el.hasAttribute("checked");
        el.value = el.getAttribute("value") ?? "";
      }
      if (!closed && !VOID.has(name)) open.push(el);
    } else add(new Text(token));
  }
  if (open.length > 1) throw new Error(`<${open.at(-1).nodeName}> is never closed`);
}

export const document = {
  activeElement: null,
  createElement: (name) => new Element(name),
};

// A page with this in it.
export function page(html = "") {
  const root = new Element("main");
  root.innerHTML = html;
  return root;
}

// Back to markup, attributes in a fixed order and indentation left out, so two
// pages can be compared by what is in them.
export function markup(node) {
  if (node.nodeType === 8) return "";
  if (node.nodeType === 3) return /^\s*\n\s*$/.test(node.nodeValue) ? "" : node.nodeValue;
  const inside = node.childNodes.map(markup).join("");
  const name = node.nodeName.toLowerCase();
  const attributes = node.attributes
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((a) => ` ${a.name}="${a.value}"`)
    .join("");
  return `<${name}${attributes}>${inside}</${name}>`;
}

// Throws on markup that opens and closes tags out of step, which a browser
// would quietly repair into something else.
export const wellFormed = (html) => void page(html);
