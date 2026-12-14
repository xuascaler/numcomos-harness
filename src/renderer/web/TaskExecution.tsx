import { DeliveryMode, PayloadKind } from '../../scheduledTask/constants';
import type { ScheduledTask, ScheduledTaskInput } from '../../scheduledTask/types';
import { MAX_TIMEOUT_SECONDS, validTimeout, validWebhook } from '../../web/tasks/options';
import { i18nService } from '../services/i18n';

export function taskExecution(task?: ScheduledTask) {
  const payload = task?.payload.kind === PayloadKind.AgentTurn ? task.payload : undefined;
  return {
    directory: payload?.workingDirectory ?? '',
    timeout: payload?.timeoutSeconds?.toString() ?? '',
    webhook: task?.delivery.mode === DeliveryMode.Webhook ? task.delivery.to ?? '' : '',
  };
}

type Fields = ReturnType<typeof taskExecution>;

export function validateExecution(fields: Fields) {
  const errors: Record<string, string> = {};
  if (!validTimeout(Number(fields.timeout))) errors.timeout = i18nService.t('webTaskTimeoutInvalid');
  if (fields.webhook.trim() && !validWebhook(fields.webhook)) errors.webhook = i18nService.t('webTaskWebhookInvalid');
  return errors;
}

export function withTaskExecution(input: ScheduledTaskInput, fields: Fields): ScheduledTaskInput {
  const to = fields.webhook.trim();
  return {
    ...input,
    delivery: input.delivery?.mode === DeliveryMode.Announce
      ? input.delivery : to ? { mode: DeliveryMode.Webhook, to } : { mode: DeliveryMode.None },
    payload: input.payload.kind === PayloadKind.AgentTurn
      ? { ...input.payload, workingDirectory: fields.directory.trim(), timeoutSeconds: Number(fields.timeout) }
      : input.payload,
  };
}

export function TaskExecution({ fields, onChange, errors, inputClass, labelClass, recipient }: {
  recipient?: { value: string; change: (value: string) => void };
  fields: Fields;
  onChange: (value: Fields) => void;
  errors: Record<string, string>;
  inputClass: string;
  labelClass: string;
}) {
  const t = (key: string) => i18nService.t(key);
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="sm:col-span-2">
          <span className={labelClass}>{t('scheduledTasksFormWorkingDirectory')}</span>
          <input value={fields.directory} className={inputClass} spellCheck={false} autoComplete="off"
            onChange={e => onChange({ ...fields, directory: e.target.value })}
            placeholder={t('webTaskDirectoryHint')} />
        </label>
        <label>
          <span className={labelClass}>{t('scheduledTasksFormTimeoutSeconds')}</span>
          <input type="number" min={0} max={MAX_TIMEOUT_SECONDS} step={1} value={fields.timeout}
            className={inputClass} onChange={e => onChange({ ...fields, timeout: e.target.value })}
            placeholder={t('scheduledTasksFormTimeoutSecondsPlaceholder')} />
          {errors.timeout && <span className="text-xs text-red-500">{errors.timeout}</span>}
        </label>
      </div>
      {recipient ? (
        <label className="block">
          <span className={labelClass}>{t('webImTarget')}</span>
          <input type="text" spellCheck={false} autoComplete="off" className={inputClass}
            value={recipient.value} placeholder={t('webImTargetHint')}
            onChange={e => recipient.change(e.target.value)} />
          <span className="mt-1 block text-xs text-secondary">{t('webImOnly')}</span>
        </label>
      ) : <label className="block">
        <span className={labelClass}>{t('scheduledTasksFormWebhookUrl')}</span>
        <input type="url" value={fields.webhook} spellCheck={false} autoComplete="off"
          className={inputClass} onChange={e => onChange({ ...fields, webhook: e.target.value })}
          placeholder={t('webTaskWebhookHint')} />
        {errors.webhook && <span className="text-xs text-red-500">{errors.webhook}</span>}
      </label>}
      <p className="rounded-lg bg-surface px-3 py-2 text-xs leading-5 text-secondary">
        {t('webTaskApprovalNotice')}
      </p>
    </>
  );
}
