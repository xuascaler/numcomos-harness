import { Delivery, type DeliverySummary } from '../contract';

const en = {
  unconfigured: 'No file required', pending: 'Awaiting file', delivered: 'File verified', missing: 'Required file missing',
  review: 'Delivery needs review', denied: 'Approvals denied', timeouts: 'Approvals timed out',
};
const zh: typeof en = {
  unconfigured: '未配置交付要求', pending: '等待文件交付', delivered: '文件已核验', missing: '未交付指定文件',
  review: '交付待核对', denied: '审批拒绝', timeouts: '审批超时',
};
const t = (key: keyof typeof en) => (navigator.language.startsWith('zh') ? zh : en)[key];

export function DeliveryStatus({ run, task }: { run: Partial<Omit<DeliverySummary, 'delivery'>> & { delivery?: Delivery | null }; task: boolean }) {
  const { delivery, denied, timeouts } = run;
  if (!task && !denied && !timeouts) return null;
  return <div>
    {task && delivery && (delivery === Delivery.missing || delivery === Delivery.review
      ? <em>{t(delivery)}</em> : <small>{t(delivery)}</small>)}
    {!!denied && <em> {t('denied')} × {denied}</em>}
    {!!timeouts && <em> {t('timeouts')} × {timeouts}</em>}
  </div>;
}
