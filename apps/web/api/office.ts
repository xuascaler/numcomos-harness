import { buildBlankSheetBytes, buildBlankSlidesBytes, buildBlankWordBytes } from '../../../src/main/office/blankDocuments';
import { readOfficeZip } from '../../../src/main/office/core/officeZip';
import { Office, officeKind, transferLimit } from '../contract';

const formats = {
  [Office.word]: ['word/document.xml', buildBlankWordBytes],
  [Office.sheet]: ['xl/workbook.xml', buildBlankSheetBytes],
  [Office.slides]: ['ppt/presentation.xml', buildBlankSlidesBytes],
} as const;

export function officeBytes(name: string, input?: Buffer) {
  const kind = officeKind(name);
  if (!kind) throw new SyntaxError();
  const [main, create] = formats[kind];
  const data = input ?? Buffer.from(create());
  try {
    const { names, xml } = readOfficeZip(data, {
      maxFileBytes: transferLimit, maxExpandedBytes: 32 * 1024 * 1024, maxPartBytes: transferLimit, maxParts: 1500,
    });
    if (!xml.has(main) || !xml.has('[Content_Types].xml') || !xml.has('_rels/.rels') ||
      names.some(n => /vbaProject|_xmlsignatures|^__proto__$/i.test(n)) ||
      [...xml.values()].some(value => /<(?:\w+:)?(?:documentProtection|sheetProtection|workbookProtection(?!\s*\/>)|modifyVerifier)\b/i.test(value))) {
      throw new SyntaxError();
    }
  } catch { throw new SyntaxError('Unsupported Office document'); }
  return data;
}
