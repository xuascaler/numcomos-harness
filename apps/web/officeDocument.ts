import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

import { Office, transferLimit } from './contract';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const book = 'xl/workbook.xml';
const deck = 'ppt/presentation.xml';
const types = '[Content_Types].xml';
const CellType = { shared: 's', inline: 'inlineStr', number: 'n' } as const;
const elements = (root: Document | Element, tag: string, ns = '*') => Array.from(root.getElementsByTagNameNS(ns, tag));
const first = (root: Document | Element, tag: string) => root.getElementsByTagNameNS('*', tag).item(0);
function make(parent: Element, tag: string, attrs: Record<string,string> = {}) {
  const el = parent.ownerDocument.createElementNS(parent.namespaceURI, parent.prefix ? parent.prefix + ':' + tag : tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}
function setText(node: Element, value: string) {
  node.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
  node.textContent = value;
}
export function column(index: number): string {
  return (index >= 26 ? column(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + index % 26);
}
function position(address: string) {
  return address.replace(/\d/g,'').split('').reduce((n,c) => n * 26 + c.charCodeAt(0) - 64, 0);
}

type XmlCodec = { parse: (xml: string) => Document; serialize: (doc: Document) => string };
const browserXml: XmlCodec = {
  parse: xml => new DOMParser().parseFromString(xml, 'application/xml'),
  serialize: doc => new XMLSerializer().serializeToString(doc),
};

export class OfficeDocument {
  private files;
  private documents = new Map<string, Document>();
  private changed = new Set<string>();
  private strings: string[] = [];
  private cells = new Map<string, Map<string, Element>>();
  pages: { name: string; path: string }[] = [];
  page = 0;
  constructor(readonly kind: Office, data: ArrayBuffer | Uint8Array, private codec: XmlCodec = browserXml) {
    this.files = unzipSync(new Uint8Array(data));
    if (kind === Office.word) {
      this.pages.push({ name: 'Word', path: 'word/document.xml' });
    } else {
      const sheet = kind === Office.sheet;
      const main = sheet ? book : deck;
      const links = elements(this.xml(this.rels(main)), 'Relationship');
      for (const page of elements(this.xml(main), sheet ? 'sheet' : 'sldId')) {
        if (page.hasAttribute('state') && page.getAttribute('state') !== 'visible') continue;
        const id = page.getAttributeNS(rel, 'id');
        const target = links.find(link => link.getAttribute('Id') === id)?.getAttribute('Target');
        if (!target || /[:\\]/.test(target)) throw new SyntaxError();
        const path = new URL(target, 'https://office.invalid/' + main).pathname.slice(1);
        if (!this.files[path] || !path.startsWith(sheet ? 'xl/worksheets/' : 'ppt/slides/')) throw new SyntaxError();
        this.pages.push({ name: page.getAttribute('name') || String(this.pages.length + 1), path });
      }
      if (sheet && this.files['xl/sharedStrings.xml']) {
        this.strings = elements(this.xml('xl/sharedStrings.xml'), 'si').map(si => elements(si,'t').map(e => e.textContent).join(''));
      }
    }
    if (!this.pages.length) throw new SyntaxError();
    this.xml(this.path);
  }
  private rels(path: string) { return path.replace(/([^/]+)$/, '_rels/$1.rels'); }
  private xml(path: string) {
    let doc = this.documents.get(path);
    if (!doc) {
      doc = this.codec.parse(strFromU8(this.files[path]));
      if (doc.doctype || first(doc,'parsererror')) throw new SyntaxError();
      this.documents.set(path, doc);
    }
    return doc;
  }
  private get path() { return this.pages[this.page].path; }
  select(index: number) {
    this.xml(this.pages[index].path);
    this.page = index;
  }
  paragraphs() {
    return elements(this.xml(this.path), 'p', this.kind === Office.word ? word : drawing);
  }
  runs(p: Element) {
    return elements(p, 't', p.namespaceURI!).filter(t => t.parentElement?.localName === 'r');
  }
  edit(p: Element, index: number, value: string) {
    let text = this.runs(p)[index];
    if (!text) {
      const run = make(p,'r');
      text = make(p,'t');
      run.append(text);
      p.insertBefore(run, first(p,'endParaRPr'));
    }
    setText(text,value);
    this.changed.add(this.path);
  }
  appendParagraph() {
    const body = first(this.xml(this.path), 'body')!;
    body.insertBefore(make(body,'p'), Array.from(body.children).find(e => e.localName === 'sectPr') ?? null);
    this.changed.add(this.path);
  }
  addSlide() {
    const previous = this.path;
    let n = this.pages.length + 1;
    while (this.files['ppt/slides/slide' + n + '.xml'] || this.documents.has('ppt/slides/slide' + n + '.xml')) n++;
    const path = 'ppt/slides/slide' + n + '.xml';
    const slide = this.xml(previous).cloneNode(true) as Document;
    const links = this.xml(this.rels(previous)).cloneNode(true) as Document;
    for (const link of elements(links,'Relationship')) {
      if (/\/(notesSlide|comments|tags)$/.test(link.getAttribute('Type') ?? '')) link.remove();
    }
    const list = first(this.xml(deck),'sldIdLst')!;
    const id = Math.max(255,...elements(list,'sldId').map(s => Number(s.getAttribute('id')))) + 1;
    let rid = 'rIdSlide' + n;
    const ids = new Set(elements(this.xml(this.rels(deck)),'Relationship').map(e => e.getAttribute('Id')));
    while (ids.has(rid)) rid += 'x';
    const node = make(list,'sldId',{ id: String(id) });
    node.setAttributeNS(rel,'r:id',rid);
    list.append(node);
    const rels = this.xml(this.rels(deck)).documentElement;
    rels.append(make(rels,'Relationship',{ Id: rid, Type: rel + '/slide', Target: path.slice(4) }));
    const content = this.xml(types).documentElement;
    content.append(make(content,'Override',{ PartName: '/' + path, ContentType: 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml' }));
    this.documents.set(path,slide);
    this.documents.set(this.rels(path),links);
    for (const part of [deck, this.rels(deck), types, path, this.rels(path)]) this.changed.add(part);
    this.page = this.pages.length;
    this.pages.push({ name: String(this.page + 1), path });
  }
  private index() {
    if (!this.cells.has(this.path)) {
      const cells = new Map<string,Element>();
      for (const cell of elements(this.xml(this.path),'c')) cells.set(cell.getAttribute('r')!,cell);
      this.cells.set(this.path,cells);
    }
    return this.cells.get(this.path)!;
  }
  cell(address: string) {
    const c = this.index().get(address);
    if (!c) return { value: '', locked: false };
    const formula = first(c,'f');
    const type = c.getAttribute('t');
    const raw = first(c,'v')?.textContent ?? '';
    const value = type === CellType.shared ? this.strings[Number(raw)] ?? '' :
      type === CellType.inline ? elements(c,'t').map(t => t.textContent).join('') : raw;
    return { value: formula ? '=' + formula.textContent : value, locked: !!formula };
  }
  setCell(address: string, value: string) {
    if (this.cell(address).locked) return;
    const doc = this.xml(this.path);
    const data = first(doc,'sheetData')!;
    const number = Number(address.match(/\d+/)![0]);
    const rows = Array.from(data.children);
    let row = rows.find(r => Number(r.getAttribute('r')) === number);
    if (!row) {
      row = make(data,'row',{ r: String(number) });
      data.insertBefore(row,rows.find(r => Number(r.getAttribute('r')) > number) ?? null);
    }
    let cell = this.index().get(address);
    if (!cell) {
      cell = make(row,'c',{ r: address });
      row.insertBefore(cell,Array.from(row.children).find(c => position(c.getAttribute('r') ?? '') > position(address)) ?? null);
      this.index().set(address,cell);
    }
    while (cell.firstChild) cell.removeChild(cell.firstChild);
    const numeric = /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value) && value.length <= 15;
    cell.setAttribute('t', numeric ? CellType.number : CellType.inline);
    const node = make(cell, numeric ? 'v' : 'is');
    if (numeric) node.textContent = value;
    else {
      const text = make(node,'t');
      setText(text,value);
      node.appendChild(text);
    }
    cell.appendChild(node);
    const dimension = first(doc,'dimension');
    if (dimension) dimension.parentNode?.removeChild(dimension);
    const workbook = this.xml(book);
    first(workbook,'calcPr')?.setAttribute('fullCalcOnLoad','1');
    this.changed.add(book);
    this.changed.add(this.path);
  }
  bytes() {
    const files = { ...this.files };
    for (const path of this.changed) files[path] = strToU8(this.codec.serialize(this.xml(path)));
    const bytes = zipSync(files,{ level: 4 });
    if (bytes.length > transferLimit) throw new RangeError();
    return bytes;
  }
  export() {
    return new Blob([new Uint8Array(this.bytes())],{ type: 'application/octet-stream' });
  }
}
