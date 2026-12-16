import { useState } from 'react';

import { Catalog, type Fleet, type ModelProvider, Ops, Route } from '../contract';
import { operationId } from './operationId';

const en = {
  disabled: 'Enable K8S_ADMIN_SETTINGS and set ADMIN_MODEL_ENDPOINTS and PROVIDER_VAULT_KEY on the control service.',
  hint: 'OpenAI Chat Completions · Changes apply only when assigned to a sleeping runtime. Wake it under Runtimes.',
  create: 'New provider', edit: 'Edit', name: 'Provider name', url: 'Approved endpoint', secret: 'API key',
  keep: 'Leave blank to keep the current key', models: 'Model IDs, comma separated. First is the default (up to 50).',
  discover: 'Load models', test: 'Test default model', charge: 'Send a short test request? The provider may charge for it.',
  save: 'Save', close: 'Cancel', remove: 'Delete', assign: 'Assign', confirm: 'Confirm this change?',
  success: 'Saved', tested: 'The model responded.', none: 'No models returned. Enter IDs manually.',
  busy: 'Version changed, provider in use or runtime busy. Refresh and check assignments.',
  failed: 'Operation failed. Check the endpoint, API key, model IDs and permissions.',
  account: 'Select a sleeping account', pending: 'Reassign to update', unavailable: 'Endpoint no longer approved',
  used: 'Assigned accounts', empty: 'No providers yet.', restore: 'Restore deployment defaults',
};
const zh: typeof en = {
  disabled: '请在管理服务启用 K8S_ADMIN_SETTINGS，配置 ADMIN_MODEL_ENDPOINTS 和 PROVIDER_VAULT_KEY。',
  hint: '支持 OpenAI Chat Completions。更新配置后需重新分配给休眠账号，再到运行环境中唤醒。',
  create: '新增供应商', edit: '编辑', name: '供应商名称', url: '已批准的服务地址', secret: 'API 密钥',
  keep: '留空保留原密钥', models: '模型 ID 用英文逗号分隔，首个为默认模型，最多 50 个。',
  discover: '获取模型列表', test: '测试默认模型', charge: '将发送一条简短测试请求，供应商可能计费。确认继续？',
  save: '保存', close: '取消', remove: '删除', assign: '分配', confirm: '确认执行此操作？',
  success: '已保存', tested: '模型响应正常。', none: '未返回模型，请手动填写模型 ID。',
  busy: '配置版本已变化、供应商仍在使用或账号忙碌，请刷新并检查分配情况。',
  failed: '操作失败，请检查地址、密钥、模型 ID 和权限。',
  account: '选择休眠账号', pending: '待重新分配', unavailable: '地址已移出白名单',
  used: '已分配账号', empty: '尚未添加供应商。', restore: '恢复部署默认值',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];
const split = (value: string) => value.split(',').map(s => s.trim()).filter(Boolean);
type Props = { data: Fleet; request: (url: string, init?: RequestInit) => Promise<Response>; refresh: () => void };

export function Providers({ data, request, refresh }: Props) {
  const [editor, edit] = useState<ModelProvider | null>();
  const [endpoint, select] = useState('');
  const [models, change] = useState('');
  const [choices, list] = useState<string[]>([]);
  const [message, notify] = useState('');
  const [busy, wait] = useState(false);
  const enabled = data.vault && data.endpoints.length > 0;
  function open(item: ModelProvider | null) {
    edit(item);
    select(item?.endpoint ?? data.endpoints[0]);
    change(item?.models.join(', ') ?? '');
    list([]);
    notify('');
  }
  async function send(action: string, item?: ModelProvider | null, fields?: object) {
    wait(true);
    notify('');
    try {
      const res = await request(Route.ops, { method: 'POST', body: JSON.stringify({
        action, operationId: operationId(), id: item?.id, revision: item?.revision, ...fields,
      }) });
      if (action === Catalog.discover) {
        const result = await res.json();
        list(result.models);
        if (!result.models.length) notify(t('none'));
      } else if (action === Catalog.test) notify(t('tested'));
      else { edit(undefined); notify(t('success')); refresh(); }
    } catch (error) {
      if (action === Ops.assign || action === Ops.resetProvider) refresh();
      notify(t(error instanceof Response && error.status === 409 ? 'busy' : 'failed'));
    } finally { wait(false); }
  }
  const selected = split(models);
  return <fieldset disabled={busy} className="providers">
    <small>{t(enabled ? 'hint' : 'disabled')}</small>
    {enabled && editor === undefined && <button onClick={() => open(null)}>{t('create')}</button>}
    {enabled && editor !== undefined && <form autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') || Catalog.save;
      if (action === Catalog.test && !confirm(t('charge'))) return;
      void send(action, editor, { endpoint, name: form.get('name'), key: form.get('key'), models: selected });
    }}>
      <b>{editor ? t('edit') + ' · ' + editor.name : t('create')}</b>
      <label>{t('name')}<input name="name" required maxLength={80} defaultValue={editor?.name} /></label>
      <label>{t('url')}<select value={endpoint} onChange={event => {
        event.currentTarget.form!.querySelector<HTMLInputElement>('input[name=key]')!.value = '';
        select(event.target.value); list([]);
      }}>
        {!data.endpoints.includes(endpoint) && <option disabled value={endpoint}>{t('unavailable')}</option>}
        {data.endpoints.map(url => <option key={url}>{url}</option>)}
      </select></label>
      <label>{t('secret')}<input type="password" name="key" autoComplete="new-password" maxLength={4096}
        required={editor?.endpoint !== endpoint} placeholder={editor?.endpoint === endpoint ? t('keep') : ''} /></label>
      <label>{t('models')}<input value={models} onChange={event => change(event.target.value)} required /></label>
      {choices.length > 0 && <div className="choices">{choices.map(id =>
        <label key={id}><input type="checkbox" checked={selected.includes(id)} onChange={event =>
          change((event.target.checked ? [...selected,id] : selected.filter(s => s !== id)).join(', '))} />{id}</label>)}</div>}
      <div className="bar">
        <button value={Catalog.save}>{t('save')}</button>
        <button value={Catalog.discover} formNoValidate>{t('discover')}</button>
        <button value={Catalog.test} formNoValidate>{t('test')}</button>
        <button type="button" onClick={() => edit(undefined)}>{t('close')}</button>
      </div>
    </form>}
    <div role="status">{message}</div>
    {editor === undefined && data.providers.map(item => {
      const assigned = data.runtimes.filter(r => r.provider_id === item.id);
      const approved = data.endpoints.includes(item.endpoint);
      return <details key={item.id}>
        <summary>{item.name} · {item.models[0]} · {t('used')} ({assigned.length})</summary>
        <small>{item.endpoint} {!approved && t('unavailable')}</small>
        <div>{item.models.join(' · ')}</div>
        {assigned.map(r => <div key={r.owner}>{r.owner} · v{r.provider_revision}
          {item.revision !== r.provider_revision && <em> · {t('pending')}</em>}
          {r.sleeping && r.enabled && !r.change && !r.waking && data.endpoints.length > 0 &&
            <button onClick={() => confirm(r.owner + ' · ' + t('restore') + '?') &&
              void send(Ops.resetProvider, undefined, { owner: r.owner })}>{t('restore')}</button>}
        </div>)}
        {enabled && approved && <form onSubmit={event => {
          event.preventDefault();
          const owner = String(new FormData(event.currentTarget).get('owner'));
          if (confirm(item.name + ' → ' + owner + '\n' + t('confirm'))) void send(Ops.assign,item,{ owner });
        }}>
          <select name="owner" required defaultValue="">
            <option value="" disabled>{t('account')}</option>
            {data.runtimes.filter(r => r.sleeping && r.enabled && !r.change && !r.waking).map(r => <option key={r.owner}>{r.owner}</option>)}
          </select><button>{t('assign')}</button>
        </form>}
        {enabled && <button onClick={() => open(item)}>{t('edit')}</button>}
        {enabled && <button disabled={!!assigned.length} onClick={() => confirm(t('remove') + ' · ' + item.name + '?') &&
          void send(Catalog.remove,item)}>{t('remove')}</button>}
      </details>;
    })}
    {enabled && editor === undefined && !data.providers.length && <small>{t('empty')}</small>}
  </fieldset>;
}
