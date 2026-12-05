/** Общие SVG-хелперы модулей карты: один источник SVG_NS и создания узлов. */
export const SVG_NS = "http://www.w3.org/2000/svg";

export function setAttrs(node: SVGElement, attrs: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
}

export function svgEl(tag: string, attrs: Readonly<Record<string, string>>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag) as SVGElement;
  setAttrs(node, attrs);
  return node;
}
