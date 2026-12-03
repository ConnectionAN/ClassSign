import {useRef, useState, type FormEvent} from 'react';
import {studentPolicyRequest} from './client';
import './student-billing-policy.css';

type ScheduleMode = 'fixed' | 'appointment';
type BillingMode = 'monthly' | 'per_lesson';
type Policy = {
  id: string;
  effective_from: string;
  schedule_mode: ScheduleMode;
  billing_mode: BillingMode;
  default_duration: number | null;
  notes: string;
};
type Rate = {id: string; effective_from: string; amount: number};
type PolicyData = {
  today: string;
  next_month: string;
  latest_issued_month: string | null;
  policies: Policy[];
  rates: Rate[];
};
type Props = {student: string; active: boolean; legacyFee: number};

const scheduleLabels = {fixed: '固定每週', appointment: '每次預約'};
const billingLabels = {monthly: '月份預收', per_lesson: '單堂課後結算'};
const currency = new Intl.NumberFormat('zh-TW', {style: 'currency', currency: 'TWD', maximumFractionDigits: 0});
const nextDay = (day: string) => new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
function monthAfter(day: string) {
  const date = new Date(day);
  date.setUTCMonth(date.getUTCMonth() + 1, 1);
  return date.toISOString().slice(0, 10);
}

export default function StudentBillingPolicy({student, active, legacyFee}: Props) {
  const [data, setData] = useState<PolicyData>();
  const [editor, setEditor] = useState<'policy' | 'rate'>();
  const [schedule, setSchedule] = useState<ScheduleMode>('fixed');
  const [billing, setBilling] = useState<BillingMode>('monthly');
  const [day, setDay] = useState('');
  const [duration, setDuration] = useState('');
  const [notes, setNotes] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef(false);

  const latest = data?.policies[0];
  const current = data?.policies.find(policy => policy.effective_from <= data.today);
  const future = data?.policies.filter(policy => policy.effective_from > data.today).reverse() ?? [];
  const currentRate = data?.rates.find(rate => rate.effective_from <= data.today);
  const ratePolicy = data?.policies.find(policy => policy.effective_from <= day);
  const effectiveRate = data?.rates.find(rate => rate.effective_from <= day);

  function minimumDay(mode: BillingMode) {
    if (!data) return '';
    const afterLatest = latest ? nextDay(latest.effective_from) : data.today;
    if (mode === (latest?.billing_mode ?? 'monthly')) return [data.today, afterLatest].sort().at(-1)!;
    const afterIssued = data.latest_issued_month ? monthAfter(data.latest_issued_month) : '';
    const afterPolicyMonth = latest ? monthAfter(latest.effective_from) : '';
    return [data.next_month, afterIssued, afterPolicyMonth].sort().at(-1)!;
  }

  async function load() {
    const result: PolicyData = await studentPolicyRequest({action: 'list', student});
    if (!Array.isArray(result.policies) || !Array.isArray(result.rates)) {
      throw Error('課程與收費設定回應格式錯誤');
    }
    setData(result);
  }

  async function refresh() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await load();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function editPolicy() {
    setSchedule(latest?.schedule_mode ?? 'fixed');
    setBilling(latest?.billing_mode ?? 'monthly');
    setDay(minimumDay(latest?.billing_mode ?? 'monthly'));
    setDuration(String(latest?.default_duration ?? ''));
    setNotes(latest?.notes ?? '');
    setError('');
    setNotice('');
    setEditor('policy');
  }

  function editRate() {
    if (!data) return;
    const from = current?.billing_mode === 'per_lesson'
      ? data.today : future.find(policy => policy.billing_mode === 'per_lesson')?.effective_from;
    if (!from) return;
    setDay(from);
    setAmount(String(data.rates.find(rate => rate.effective_from <= from)?.amount ?? legacyFee));
    setError('');
    setNotice('');
    setEditor('rate');
  }

  function chooseModes(scheduleMode: ScheduleMode, billingMode: BillingMode) {
    setSchedule(scheduleMode);
    setBilling(billingMode);
    const minimum = minimumDay(billingMode);
    const changesBilling = billingMode !== (latest?.billing_mode ?? 'monthly');
    setDay(day < minimum || (changesBilling && !day.endsWith('-01')) ? minimum : day);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editor || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await studentPolicyRequest(editor === 'policy' ? {
        action: 'save_policy', student, effective_from: day, schedule_mode: schedule,
        billing_mode: billing, expected_policy: latest?.id ?? null,
        default_duration: duration === '' ? null : Number(duration), notes,
      } : {
        action: 'save_rate', student, effective_from: day,
        expected_rate: effectiveRate?.id ?? null, amount: Number(amount),
      });
      setNotice(editor === 'policy' ? '課程與收費設定已儲存' : '單堂費率已儲存');
      setEditor(undefined);
      await load();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <details className="student-billing-policy" onToggle={event => {
    if (event.currentTarget.open && !data) void refresh();
  }}>
    <summary>課程與收費設定</summary>
    <p className="muted">「每次預約」依預約日期的設定判定。單堂課完成雙簽後建立應收。</p>
    {error && <p className="alert" role="alert">{error} <button type="button" disabled={busy}
      onClick={() => {setEditor(undefined); void refresh();}}>重新載入設定</button></p>}
    {notice && <p role="status">{notice}</p>}
    {!data && busy && <p role="status">正在讀取設定…</p>}
    {data && <>
      <p><strong>目前設定</strong>　{scheduleLabels[current?.schedule_mode ?? 'fixed']} · {billingLabels[current?.billing_mode ?? 'monthly']}
        {' · '}{currency.format(current?.billing_mode === 'per_lesson' ? currentRate?.amount ?? legacyFee : legacyFee)} / 堂</p>
      {current?.default_duration && <p>預設課程長度 {current.default_duration} 分鐘</p>}
      {current?.notes && <p className="policy-note">{current.notes}</p>}
      {future.map(policy => <p key={policy.id}><strong>{policy.effective_from} 起</strong>　{scheduleLabels[policy.schedule_mode]} · {billingLabels[policy.billing_mode]}</p>)}
      {active && !editor && <div className="actions">
        <button type="button" disabled={busy} onClick={editPolicy}>新增生效設定</button>
        {(current?.billing_mode === 'per_lesson' || future.some(policy => policy.billing_mode === 'per_lesson')) &&
          <button type="button" disabled={busy} onClick={editRate}>新增單堂費率</button>}
      </div>}
      {active && editor && <form onSubmit={save} aria-label={editor === 'policy' ? '新增生效設定' : '新增單堂費率'}>
        <fieldset disabled={busy}>
          {editor === 'policy' ? <>
            <label>排課方式<select value={schedule} onChange={event => {
              const mode = event.target.value as ScheduleMode;
              chooseModes(mode, mode === 'appointment' ? 'per_lesson' : billing);
            }}><option value="fixed">固定每週</option><option value="appointment">每次預約</option></select></label>
            <label>收費方式<select value={billing} onChange={event => chooseModes(schedule, event.target.value as BillingMode)}>
              <option value="monthly" disabled={schedule === 'appointment'}>月份預收</option>
              <option value="per_lesson">單堂課後結算</option>
            </select></label>
            <label>預設課程長度（分鐘）<input type="number" min="1" max="1440" value={duration} onChange={event => setDuration(event.target.value)}/></label>
            <label>設定備註<textarea rows={2} maxLength={4000} value={notes} onChange={event => setNotes(event.target.value)}/></label>
            {billing !== (latest?.billing_mode ?? 'monthly') && <p className="muted">收費方式從尚未開立的月份首日切換。</p>}
          </> : <label>單堂費率（TWD）<input type="number" required min="0" max="1000000" value={amount} onChange={event => setAmount(event.target.value)}/></label>}
          <label>生效日期<input type="date" required min={editor === 'policy' ? minimumDay(billing) : data.today}
            value={day} onChange={event => setDay(event.target.value)}/></label>
          {editor === 'rate' && ratePolicy?.billing_mode !== 'per_lesson' && <p className="muted">請選擇適用單堂收費的日期。</p>}
          <div className="actions">
            <button type="button" onClick={() => setEditor(undefined)}>取消</button>
            <button className="primary" disabled={editor === 'rate' && ratePolicy?.billing_mode !== 'per_lesson'}>
              {busy ? '儲存中…' : editor === 'policy' ? '儲存設定' : '儲存費率'}
            </button>
          </div>
        </fieldset>
      </form>}
      {(data.policies.length > 0 || data.rates.length > 0) && <details>
        <summary>設定與費率歷史</summary>
        <ul>
          {data.policies.map(policy => <li key={policy.id}>{policy.effective_from} 起　{scheduleLabels[policy.schedule_mode]} · {billingLabels[policy.billing_mode]}
            {policy.default_duration !== null && ` · ${policy.default_duration} 分鐘`}{policy.notes && <div className="policy-note">{policy.notes}</div>}</li>)}
          {data.rates.map(rate => <li key={rate.id}>{rate.effective_from} 起　單堂費率 {currency.format(rate.amount)}</li>)}
        </ul>
      </details>}
    </>}
  </details>;
}
