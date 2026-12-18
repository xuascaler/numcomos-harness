import type { IncomingMessage, ServerResponse } from 'node:http';

import { ManagedWeb as M } from '../../../src/shared/localWeb/managed';
import { Route } from '../contract';

const zh = {
  title: '登录工作区', token: '访问令牌', connect: '进入工作区', sso: '企业单点登录',
  register: '使用邀请码注册', label: '显示名称', invite: '邀请码', submit: '创建账号',
  invalid: '凭据无效或已失效，请重试。', saved: '账号已创建。请保存下方仅显示一次的访问令牌，用它登录工作区。',
  waiting: '工作区暂时不可用，请稍后重试。', hint: '登录后打开你的专属项目、文件和对话。',
};
const en: typeof zh = {
  title: 'Sign in', token: 'Access token', connect: 'Open workspace', sso: 'Enterprise SSO',
  register: 'Register with an invitation', label: 'Display name', invite: 'Invitation code', submit: 'Create account',
  invalid: 'Invalid or expired credentials. Please try again.', saved: 'Account created. Save this one-time access token and use it to sign in.',
  waiting: 'Workspace unavailable. Please try again later.', hint: 'Access your private projects, files and conversations.',
};

export function loginPage(req: IncomingMessage, res: ServerResponse, sso: boolean, invites: boolean,
  next: string, status = 200, token?: string) {
  const query = next === '/' ? '' : '?next=' + encodeURIComponent(next);
  const chinese = /^zh/i.test(req.headers['accept-language'] ?? '');
  const t = (key: keyof typeof zh) => (chinese ? zh : en)[key];
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'referrer-policy': 'same-origin', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
  res.end(`<!doctype html><html lang="${chinese ? 'zh-CN' : 'en'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t('title')} · LobsterAI</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f7f7f8;color:#19191c;font:15px/1.55 system-ui,sans-serif}
main{width:min(92vw,420px);padding:36px 32px;border:1px solid #e5e5e8;background:white;border-radius:18px;box-shadow:0 12px 36px #00000008}
b{color:#e34220}h1{margin:20px 0 4px;font-size:25px}p{margin:0 0 24px;color:#60616b}input,button,a{display:block;width:100%;padding:11px 13px;border:1px solid #dadbe0;border-radius:9px;font:inherit;background:white;color:inherit}
input{margin:6px 0 16px}button,summary{cursor:pointer}button{color:white;background:#202124;border:0;font-weight:600}a{margin-top:10px;text-decoration:none;text-align:center}
details{border-top:1px solid #eee;margin-top:24px;padding-top:16px}summary{color:#646570;margin-bottom:12px}aside{padding:12px;border-radius:8px;background:#fff2e9;margin:12px 0}code{display:block;overflow-wrap:anywhere;user-select:all}
</style></head><body><main><b>LobsterAI</b><h1>${t('title')}</h1><p>${t('hint')}</p>
${token ? '<aside>' + t('saved') + '<code>' + token + '</code></aside>' :
    status >= 400 ? '<aside role="alert">' + t(status === 503 ? 'waiting' : 'invalid') + '</aside>' : ''}
<form action="${M.Login}${query}" method="post"><label>${t('token')}<input type="password" name="token" autocomplete="current-password" required></label>
<button>${t('connect')}</button></form>${sso ? '<a href="' + Route.login + '">' + t('sso') + '</a>' : ''}
${invites ? `<details><summary>${t('register')}</summary><form action="${M.Register}${query}" method="post">
<label>${t('label')}<input name="label" maxlength="80" required></label><label>${t('invite')}<input name="invite" type="password" autocomplete="off" required></label>
<button>${t('submit')}</button></form></details>` : ''}</main></body></html>`);
}
