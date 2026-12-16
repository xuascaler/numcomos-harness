import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { expect, test } from 'vitest';

import { officeBytes } from './office';

test('workbook protection distinguishes empty openpyxl markers from locked workbooks', () => {
  const name = 'sample.xlsx';
  const parts = unzipSync(officeBytes(name));
  const path = 'xl/workbook.xml';
  const xml = strFromU8(parts[path]);
  const withMarker = (marker: string) => {
    parts[path] = strToU8(xml.replace('<sheets>', marker + '<sheets>'));
    return Buffer.from(zipSync(parts));
  };
  const open = withMarker('<workbookProtection/>');
  expect(officeBytes(name, open)).toEqual(open);
  expect(() => officeBytes(name, withMarker('<workbookProtection lockStructure="1"/>'))).toThrow();
  expect(() => officeBytes('sample.docx', open)).toThrow();
  parts['xl/vbaProject.bin'] = new Uint8Array([1]);
  expect(() => officeBytes(name, withMarker(''))).toThrow();
});
