import { BrowserCredentialLoginTool } from '../../shared/browserCredentials/constants';
import {
  AgentBrowserPageUrl,
  type BrowserWebAccessConfig,
  normalizeBrowserHostnamePolicyList,
} from '../../shared/browserWebAccess/constants';

export const BrowserMcpTool = {
  ListPages: 'list_pages',
  NewPage: 'new_page',
  SelectPage: 'select_page',
  ClosePage: 'close_page',
  NavigatePage: 'navigate_page',
  TakeSnapshot: 'take_snapshot',
  TakeScreenshot: 'take_screenshot',
  Click: 'click',
  Fill: 'fill',
  FillForm: 'fill_form',
  Hover: 'hover',
  Drag: 'drag',
  UploadFile: 'upload_file',
  PressKey: 'press_key',
  ResizePage: 'resize_page',
  HandleDialog: 'handle_dialog',
  EvaluateScript: 'evaluate_script',
  WaitFor: 'wait_for',
  LoginWithSavedCredential: BrowserCredentialLoginTool.Name,
} as const;

export const isBlockedAgentBrowserUrl = (url: string, config: BrowserWebAccessConfig): boolean => {
  if (url === AgentBrowserPageUrl.Blank) return false;
  let hostname: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  } catch {
    return true;
  }

  return normalizeBrowserHostnamePolicyList(config.blockedHostnames).some(entry => {
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1);
      return hostname.endsWith(suffix) && hostname.length > suffix.length;
    }
    return hostname === entry || (entry.startsWith('www.') && hostname === entry.slice(4));
  });
};
