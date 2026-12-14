import { SkillAction, SkillArchive, SkillPicker, SkillReview } from '@shared/localWeb/skillConstants';
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { AgentRoute } from '../../web/agent/constants';
import { AGENT_HEADER } from '../../web/workspaces/constants';
import { bindAgent } from './api';
import { skills } from './skills';

const fetcher = vi.fn<typeof fetch>();
function file(relative: string, text: string) {
  return Object.assign(new File([text], relative.split('/').pop()!), { webkitRelativePath: relative });
}

function picker(files: File[]) {
  const input = {
    files,
    webkitdirectory: false,
    onchange() {},
    oncancel() {},
    click() { if (this.files.length > 0) this.onchange(); else this.oncancel(); },
  };
  vi.stubGlobal('document', { createElement: () => input });
  return input;
}

beforeEach(() => vi.stubGlobal('fetch', fetcher.mockReset()));
afterEach(() => {
  bindAgent(() => 'main');
  vi.unstubAllGlobals();
});

test('the folder picker copies only skill sources to the skill endpoint and refreshes the catalog', async () => {
  const input = picker([
    file('test/SKILL.md', '# Sample'), file('test/.env', 'ignored'),
    file('test/.git/config', 'ignored'), file('test/node_modules/lib.js', 'ignored'),
    file('test/scripts/convert.py', 'example'),
  ]);
  fetcher.mockResolvedValueOnce(Response.json({ skills: [] }));
  const changed = vi.fn();
  const off = skills.onChanged(changed);
  try {
    expect((await skills.download(SkillPicker.Folder)).success).toBe(true);
    expect(input.webkitdirectory).toBe(true);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe(AgentRoute.Skills);
    expect(new Headers(init?.headers).get('content-type')).toBe(SkillArchive.Mime);
    const zip = unzipSync(new Uint8Array(await (init?.body as Blob).arrayBuffer()));
    expect(Object.keys(zip)).toEqual(['test/SKILL.md', 'test/scripts/convert.py']);
    expect(strFromU8(zip['test/SKILL.md'])).toBe('# Sample');
    expect(changed).toHaveBeenCalledOnce();
  } finally { off(); }
});

test('ZIP cancellation skips uploads and safety review follows the agent that initiated the request', async () => {
  picker([]);
  expect(await skills.download(SkillPicker.Zip)).toMatchObject({ cancelled: true });
  expect(fetcher).not.toHaveBeenCalled();
  picker([new File(['archive'], 'sample.zip')]);
  fetcher.mockResolvedValueOnce(Response.json({ pendingInstallId: 'review', auditReport: {} }));
  bindAgent(() => 'original');
  await skills.download(SkillPicker.Zip);
  bindAgent(() => 'new-agent');
  fetcher.mockResolvedValueOnce(Response.json({ skills: [] }));
  await skills.confirmInstall('review', SkillReview.Disabled);
  const init = fetcher.mock.calls[1][1]!;
  expect(new Headers(init.headers).get(AGENT_HEADER)).toBe('original');
  expect(JSON.parse(String(init.body))).toEqual({ action: SkillAction.Confirm, pendingId: 'review', review: SkillReview.Disabled });
});
