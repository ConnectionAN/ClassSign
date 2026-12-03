import {useEffect,useRef,useState} from 'react';
import {singleBillingRequest} from './client';
import {Button,SectionHeading,StatusBadge} from './UI';
import './single-billing.css';

type Student = {id:string;name:string;active:number};
type Receivable = {
  id:string; lesson_id:string|null; material_id:string|null; recognition_day:string; amount:number; paid:number;
  state:'active'|'correction'|'void'; snapshot:{name?:string;schedule_mode?:string};
};
type Material = {id:string;name:string;amount:number;purchased:string};
type Receipt = {
  id:string; amount:number; method:'cash'|'transfer'; payment_day:string; notes:string;
  reverses:string|null; reversal_reason:string|null; allocations:{receivable_id:string;amount:number}[];
};
type Data = {
  receivables:Receivable[];materials:Material[];transactions:Receipt[];
  audit:{entity:string;action:string;reason:string|null;created_at:string}[];
};
const empty:Data = {receivables:[],materials:[],transactions:[],audit:[]};
const dayNow = () => new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Taipei'});
const money = new Intl.NumberFormat('zh-TW',{style:'currency',currency:'TWD',maximumFractionDigits:0}).format;
const balance = (item:Receivable) => item.state==='void' ? 0 : item.amount-item.paid;
const status = (item:Receivable) => item.state==='void' ? '已作廢' : item.state==='correction' ? '待更正'
  : balance(item)===0 ? '已結清' : item.paid>0 ? '部分收款' : '待收款';
const itemName = (item:Receivable) => item.material_id ? item.snapshot.name??'教材' : '單堂課程';

export default function SingleBilling({students,initialStudent,revision:studioRevision,onLesson}:{
  students:Student[];initialStudent?:string;revision:number;onLesson:(student:string,lesson:string)=>void;
}) {
  const [student,setStudent] = useState(initialStudent??'');
  const [search,setSearch] = useState('');
  const [data,setData] = useState<Data>(empty);
  const [loading,setLoading] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [from,setFrom] = useState('');
  const [to,setTo] = useState('');
  const [state,setState] = useState('');
  const [mode,setMode] = useState('');
  const [paymentFilter,setPaymentFilter] = useState('');
  const [amounts,setAmounts] = useState<Record<string,string>>({});
  const [actual,setActual] = useState('');
  const [method,setMethod] = useState('cash');
  const [day,setDay] = useState(dayNow);
  const [notes,setNotes] = useState('');
  const [correction,setCorrection] = useState<{action:'reverse'|'void_receivable';id:string}|null>(null);
  const [reason,setReason] = useState('');
  const [requestId,setRequestId] = useState(() => crypto.randomUUID());
  const requestInFlight = useRef(false);
  const revision = useRef(0);

  async function load() {
    if (!student) return;
    const version = ++revision.current;
    setLoading(true);
    try {
      const result = await singleBillingRequest({action:'list',student});
      if (version===revision.current) setData({...empty,...result});
    } catch (problem) {
      if (version===revision.current) setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      if (version===revision.current) setLoading(false);
    }
  }

  useEffect(() => {
    setData(empty);
    setError('');
    setNotice('');
    setAmounts({});
    setActual('');
    setNotes('');
    setCorrection(null);
    setRequestId(crypto.randomUUID());
    void load();
    return () => {revision.current++;};
  },[student,studioRevision]);

  async function send(fields:Record<string,unknown>,message:string,reset = false) {
    if (requestInFlight.current) return;
    requestInFlight.current=true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await singleBillingRequest({...fields,student,request_id:requestId});
      setNotice(message);
      if (reset) {
        setAmounts({});
        setActual('');
        setNotes('');
      }
      setCorrection(null);
      setRequestId(crypto.randomUUID());
      await load();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
    } finally {
      requestInFlight.current=false;
      setBusy(false);
    }
  }

  const due = data.receivables.filter(item => item.state!=='void').reduce((sum,item)=>sum+balance(item),0);
  const byMethod = new Set(data.transactions.filter(t=>t.method===paymentFilter)
    .flatMap(t=>t.allocations.map(allocation=>allocation.receivable_id)));
  const visible = data.receivables.filter(item =>
    (!from||item.recognition_day>=from) && (!to||item.recognition_day<=to) &&
    (!state||status(item)===state) && (!mode||item.snapshot.schedule_mode===mode) &&
    (!paymentFilter||byMethod.has(item.id)),
  ).sort((a,b)=>Number(balance(b)>0)-Number(balance(a)>0));
  const selected = data.receivables.filter(item => item.id in amounts && item.state==='active' && balance(item)>0);
  const allocations = Object.fromEntries(selected.map(item=>[item.id,Number(amounts[item.id])] as const).filter(([,amount])=>amount>0));
  const total = Object.values(allocations).reduce((sum,amount)=>sum+amount,0);
  const collected = actual==='' ? total : Number(actual);
  const canCollect = total>0 && collected===total &&
    selected.every(item=>Number.isSafeInteger(Number(amounts[item.id])) && Number(amounts[item.id])>=0 && Number(amounts[item.id])<=balance(item));
  const reversed = new Set(data.transactions.map(transaction=>transaction.reverses).filter(Boolean));

  function toggle(item:Receivable) {
    setAmounts(previous=>{
      const next={...previous};
      if (item.id in next) delete next[item.id];
      else next[item.id]=String(balance(item));
      return next;
    });
    setActual('');
  }

  function startCorrection(action:'reverse'|'void_receivable',id:string) {
    setReason('');
    setCorrection({action,id});
    setError('');
  }

  return <section className="single-billing records" aria-label="單堂帳款管理">
    <SectionHeading title="單堂帳款" actions={student&&<Button disabled={busy||loading} onClick={load}>重新整理</Button>}/>
    <div className="single-billing-fields">
      <label>搜尋學生<input value={search} onChange={event=>setSearch(event.target.value)}/></label>
      <label>學生<select value={student} disabled={busy} onChange={event=>setStudent(event.target.value)}>
        <option value="">請選擇學生</option>
        {students.filter(person=>person.id===student||person.name.toLowerCase().includes(search.trim().toLowerCase())).map(person=>
          <option key={person.id} value={person.id}>{person.name}{person.active?'':'（已封存）'}</option>)}
      </select></label>
    </div>
    {error&&<p className="alert" role="alert">{error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {student&&loading&&<p role="status">讀取單堂帳款中…</p>}
    {student&&<>
      <p>未收餘額 <strong>{money(due)}</strong></p>
      {data.materials.length>0&&<section className="ui-subsection"><h3>待列帳教材</h3>
        {data.materials.map(material=><div className="single-billing-line" key={material.id}>
          <span>{material.purchased} · {material.name} · {money(material.amount)}</span>
          <Button disabled={busy} onClick={()=>send({action:'issue_material',id:material.id},'教材已列入單堂帳款')}>列入單堂帳款</Button>
        </div>)}
      </section>}
      <div className="single-billing-fields" aria-label="應收篩選">
        <label>應收起日<input type="date" value={from} onChange={event=>setFrom(event.target.value)}/></label>
        <label>應收迄日<input type="date" value={to} onChange={event=>setTo(event.target.value)}/></label>
        <label>應收狀態<select value={state} onChange={event=>setState(event.target.value)}><option value="">全部</option>
          {['待收款','部分收款','已結清','待更正','已作廢'].map(value=><option key={value}>{value}</option>)}</select></label>
        <label>排課方式<select value={mode} onChange={event=>setMode(event.target.value)}><option value="">全部</option>
          <option value="fixed">固定單堂</option><option value="appointment">彈性單堂</option></select></label>
        <label>付款方式<select value={paymentFilter} onChange={event=>setPaymentFilter(event.target.value)}><option value="">全部</option>
          <option value="cash">現金</option><option value="transfer">轉帳</option></select></label>
      </div>
      {!loading&&!visible.length&&<p className="muted">沒有符合條件的單堂帳款。</p>}
      {visible.map(item=><div className="single-billing-line" key={item.id}>
        <div>
          {item.state==='active'&&balance(item)>0
            ? <label className="check"><input type="checkbox" checked={item.id in amounts} disabled={busy} onChange={()=>toggle(item)}/>
              {item.recognition_day} · {itemName(item)}</label>
            : <strong>{item.recognition_day} · {itemName(item)}</strong>}
          <p>應收 {money(item.amount)} · 已收 {money(item.paid)} · 未收 {money(balance(item))}</p>
        </div>
        <div className="actions"><StatusBadge>{status(item)}</StatusBadge>
          {item.lesson_id&&<Button onClick={()=>onLesson(student,item.lesson_id!)}>查看簽到</Button>}
          {(item.state==='correction'||(item.state==='active'&&item.material_id))&&
            <Button disabled={busy} onClick={()=>startCorrection('void_receivable',item.id)}>作廢應收</Button>}
        </div>
      </div>)}
      {selected.length>0&&<section className="ui-subsection"><h3>登記收款</h3><form onSubmit={event=>{
        event.preventDefault();
        if(canCollect) void send({action:'collect',allocations,amount:collected,method,payment_day:day,notes},'已登記收款',true);
      }}>
        <fieldset disabled={busy}>
          <div className="single-billing-fields">{selected.map(item=><label key={item.id}>
            {item.recognition_day} · {itemName(item)} 分配金額
            <input type="number" min="0" max={balance(item)} value={amounts[item.id]} required
              onChange={event=>setAmounts({...amounts,[item.id]:event.target.value})}/>
          </label>)}</div>
          <div className="single-billing-fields">
            <label>實際收款金額<input type="number" min="1" required value={actual===''?total:actual} onChange={event=>setActual(event.target.value)}/></label>
            <label>本次付款方式<select value={method} onChange={event=>setMethod(event.target.value)}><option value="cash">現金</option><option value="transfer">轉帳</option></select></label>
            <label>收款日期<input type="date" required max={dayNow()} value={day} onChange={event=>setDay(event.target.value)}/></label>
          </div>
          <label>收款備註<input maxLength={500} value={notes} onChange={event=>setNotes(event.target.value)}/></label>
          {collected!==total&&<p className="muted">分配合計 {money(total)} 須等於實際收款。</p>}
          <Button variant="primary" type="submit" disabled={!canCollect||busy}>確認單堂收款</Button>
        </fieldset>
      </form></section>}
      <section className="ui-subsection"><h3>收款紀錄</h3>
        {!data.transactions.length&&<p className="muted">尚無單堂收款。</p>}
        {data.transactions.filter(transaction=>!paymentFilter||transaction.method===paymentFilter).map(transaction=>
          <details className="single-billing-receipt" key={transaction.id}>
            <summary>{transaction.payment_day} · {transaction.method==='cash'?'現金':'轉帳'} · {money(transaction.amount)}
              {transaction.reverses?' · 沖銷':reversed.has(transaction.id)?' · 已沖銷':''}</summary>
            {transaction.notes&&<p>{transaction.notes}</p>}
            {transaction.reversal_reason&&<p>{transaction.reversal_reason}</p>}
            <ul>{transaction.allocations.map(allocation=>{
              const item=data.receivables.find(candidate=>candidate.id===allocation.receivable_id);
              return <li key={allocation.receivable_id}>{item?item.recognition_day+' · '+itemName(item):allocation.receivable_id} · {money(allocation.amount)}</li>;
            })}</ul>
            {!transaction.reverses&&!reversed.has(transaction.id)&&<Button disabled={busy} onClick={()=>startCorrection('reverse',transaction.id)}>沖銷整筆收款</Button>}
          </details>)}
      </section>
      {data.audit.length>0&&<details><summary>帳務異動紀錄</summary><ul>{data.audit.map((entry,index)=><li key={entry.entity+entry.created_at+index}>
        {new Date(entry.created_at).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})} ·
        {' '}{({issue_lesson:'開立課程應收',issue_material:'開立教材應收',collect:'登記收款',reverse:'沖銷收款',
          attendance_void:'簽到作廢，應收待更正',void_receivable:'作廢應收'} as Record<string,string>)[entry.action]??entry.action}
        {entry.reason&&' · '+entry.reason}
      </li>)}</ul></details>}
    </>}
    {correction&&<div className="overlay"><section className="dialog" role="dialog" aria-modal="true" aria-label={correction.action==='reverse'?'沖銷收款':'作廢應收'}>
      <h2>{correction.action==='reverse'?'沖銷整筆收款':'作廢應收'}</h2>
      {correction.action==='reverse'&&<p>此操作會沖銷本次全部分配，並保留原收款紀錄。</p>}
      {error&&<p className="alert" role="alert">{error}</p>}
      <form onSubmit={event=>{
        event.preventDefault();
        void send({...correction,reason,payment_day:dayNow()},correction.action==='reverse'?'已沖銷收款':'應收已作廢',true);
      }}>
        <label>更正原因<textarea required maxLength={500} value={reason} onChange={event=>setReason(event.target.value)}/></label>
        <div className="actions"><Button type="button" disabled={busy} onClick={()=>setCorrection(null)}>取消</Button>
          <Button variant="primary" type="submit" disabled={busy||!reason.trim()}>確認更正</Button></div>
      </form>
    </section></div>}
  </section>;
}
