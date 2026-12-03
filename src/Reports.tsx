import {ReportMetricCard,ReportSectionHeading,ReportCollectionBar,ReportBreakdown,StatusBadge} from './UI';
import {MobileReportSection} from './Mobile';
import {useEffect,useRef,useState} from 'react';
import {supabase} from './client';
import {buildIntegratedReports,buildReports,csvText,periodRange,statusLabel,singleStatusLabel,billingModeLabel,TEACHER,type BillingMode,type Snapshot} from './reportModel';
import {integratedReportRows,type ReportAction} from './integratedReportRows';
const titles=['營運總覽','學費袋報表','實際收款報表','課務統計','教材代收報表'];
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Taipei'});
const cash=(v:number)=>new Intl.NumberFormat('zh-TW',{style:'currency',currency:'TWD',currencyDisplay:'code',maximumFractionDigits:0}).format(v).replace('TWD', 'NT$').replace(/\s/g,'');
export default function Reports({onInvoice,onSingle,onLesson}:{onInvoice:(student:string,month:string,id:string)=>void;onSingle?:(student:string)=>void;onLesson?:(student:string,lesson:string)=>void}){
 const [category,setCategory]=useState(0),[mode,setMode]=useState('month'),[anchor,setAnchor]=useState(today().slice(0,7));
 const [range,setRange]=useState(()=>periodRange('month',today())),[student,setStudent]=useState(''),[status,setStatus]=useState('');
 const [billingMode,setBillingMode]=useState<''|BillingMode>(''),[cashBasis,setCashBasis]=useState<'auto'|'payment'|'cohort'>('auto');
 const [receivableDetail,setReceivableDetail]=useState('');
 const [materialBasis,setMaterialBasis]=useState<'purchase'|'invoice'>('purchase');
 const [data,setData]=useState<Snapshot|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true),[refresh,setRefresh]=useState(0);
 const serial=useRef(0);
 const valid=!!range.from&&!!range.to&&range.from<=range.to&&Date.parse(range.to)-Date.parse(range.from)<=3660*86400000;
 useEffect(()=>{
  const seq=++serial.current;setData(null);setError('');setLoading(valid);
  if(valid){void (async()=>{try{
   if(!supabase)throw Error('尚未設定 Supabase');
   const {data,error}=await supabase.rpc('report_snapshot',{date_from:range.from,date_to:range.to});
   if(error)throw Error(error.message);
   if(!data||!['students','invoices','items','payments','adjustments','materials','lessons','sessions','pending'].every(k=>Array.isArray(data[k])))throw Error('報表資料格式不完整');
   if(seq===serial.current)setData(data as Snapshot);
  }catch(e){if(seq===serial.current)setError('報表讀取失敗：'+(e as Error).message)}finally{if(seq===serial.current)setLoading(false)}})()}
  return()=>{serial.current++};
 },[range.from,range.to,refresh,valid]);
 function changePeriod(nextMode:string,nextAnchor:string){setMode(nextMode);setAnchor(nextAnchor);if(nextMode!=='custom'&&nextAnchor)setRange(periodRange(nextMode,nextAnchor))}
 const hasSingle=!!(data?.has_single||data?.single_receivables?.length||data?.single_transactions?.length);
 const showMixed=billingMode==='per_lesson'||(billingMode===''&&hasSingle);
 const actualCash=category===2&&(showMixed||cashBasis==='payment'||(cashBasis==='auto'&&Array.isArray(data?.single_transactions)));
 const showCourseDimensions=category===3&&(showMixed||billingMode==='monthly');
 const useIntegrated=showMixed||actualCash||showCourseDimensions;
 const labels=showMixed?singleStatusLabel:statusLabel;
 const effectiveStatus=category===3||(!showMixed&&(status==='correction'||status==='void'))?'':status;
 const filters={...range,student,status:effectiveStatus,materialBasis};
 const integrated=data?buildIntegratedReports(data,filters,billingMode):null;
 const monthlyData=data&&billingMode==='monthly'?{
  ...data,lessons:data.lessons.filter(l=>l.billing_mode!=='per_lesson'),
  sessions:data.sessions.filter(c=>c.billing_mode!=='per_lesson'),
 }:data;
 const report=monthlyData?buildReports(monthlyData,filters):null;
 const selectedReceivable=integrated?.single.find(item=>item.id===receivableDetail);
 const title=category===1&&showMixed?'應收帳款報表':titles[category];
 // Exclude void history from every report presentation, export and invoice action.
 const visibleBags=report?.bags.filter(bag=>bag.state!=='void')||[];
 const s=showMixed?integrated?.summary:billingMode==='monthly'?integrated?.monthly.summary:report?.summary;
 const c=showCourseDimensions?integrated?.course:report?.course;
 const cashRows=actualCash?integrated?.receipts??[]:report?.receipts??[];
 const cashTotal=actualCash?integrated?.receiptTotal??0:s?.cash??0;
 const materialRows=showMixed||billingMode==='monthly'?integrated?.materials??[]:report?.materials??[];
 const materialStates=['待代收','已列帳待結清','整張學費袋結清',...(showMixed?
  ['單堂教材待收款','單堂教材部分收款','單堂教材已結清','單堂教材待更正']:[])];
 const netByMethod=(method:string)=>cashRows.filter(p=>p.method===method).reduce((n,p)=>n+Number(p.amount),0);
 let headers:string[]=[],rows:(string|number)[][]=[],rowActions:ReportAction[]=[];
 if(useIntegrated&&integrated){
  ({headers,rows,actions:rowActions}=integratedReportRows(category,integrated,billingMode!=='per_lesson'));
 }else if(report&&s&&c){
  if(category===0){headers=['統計項目','數值（TWD／堂）'];rows=[['本期開立應收',s.due],['本期學費袋已配置收款（截至查詢時）',s.allocated],['本期學費袋未收（截至查詢時）',s.outstanding],['本期實收淨額（學費袋月份）',s.cash],['前期學費袋未收（截至查詢時）',s.priorDebt],['目前待抵扣（不限期間）',s.credit],['目前待補收調整（不限期間）',s.debit],['完成雙簽堂數',c.completed],['已授課金額（簽到快照）',c.taught]]}
  if(category===1){headers=['學生','學費袋月份','狀態','學費袋金額','已配置收款','未收'];rows=visibleBags.map(v=>[v.student_name,v.month.slice(0,7),statusLabel[v.status],v.total,v.paid,v.balance])}
  if(category===2){headers=['付款日期','學生','配置學費袋月份','方式','類型','金額','備註'];rows=report.receipts.map(p=>[p.day,p.student_name,p.month.slice(0,7),p.method==='cash'?'現金':'轉帳',p.reverses?'沖銷（非退款證明）':'收款',p.amount,p.notes])}
  if(category===3){headers=['日期','學生','授課老師','簽到金額','課程類型'];rows=report.lessons.map(l=>[l.day,report.name(l.student),TEACHER,l.fee,data!.sessions.some(c=>c.id===l.session&&c.original)?'補課':'一般／加課'])}
  if(category===4){headers=['學生','教材','購入日期','代收學費袋月份','代收金額','狀態'];rows=materialRows.map(m=>[m.student_name,m.name,m.purchased,m.month.slice(0,7)==='尚未列帳'?'尚未列帳':m.month.slice(0,7),m.amount,m.state])}
 }
 const displayHeaders=category===4&&!useIntegrated?[...headers.slice(0,2),'數量',...headers.slice(2)]:headers;
 const displayRows=category===4&&!useIntegrated?rows.map((row,i)=>[...row.slice(0,2),materialRows[i].quantity,...row.slice(2)]):rows;
 const displayValue=(value:string|number,column:number,row:number)=>typeof value!=='number'?value:category===0&&row===7?`${value.toLocaleString('zh-TW')} 堂`:category===4&&column===2?value.toLocaleString('zh-TW'):cash(value);
 // Display scales only: original summary totals and report model are never changed.
 const collectionPercentage=s&&s.due>0&&s.allocated>=0&&s.outstanding>=0?s.allocated/s.due*100:null;
 const breakdown=(items:{label:string;amount:number}[],money=true)=>{const max=Math.max(0,...items.map(v=>v.amount));return items.map(v=>({label:v.label,value:money?cash(v.amount):`${v.amount.toLocaleString('zh-TW')} 堂`,width:v.amount>=0&&max>0?v.amount/max*100:null}))};
 const collectionChart=s&&<ReportCollectionBar label="本期收款概況" percentage={collectionPercentage} received={cash(s.allocated)} outstanding={cash(s.outstanding)} note={s.due<=0?'本期無正數正式應收，不計算收款比例。':s.allocated<0?'已配置收款為負數，請核對沖銷紀錄；不顯示比例。':`比例依本期${showMixed?'':'學費袋'}已配置收款／正式應收；不含待抵扣、前期未收。${s.allocated>s.due?'已配置超過應收，圖形以 100% 為上限，金額及比例保留實值。':''}`}/>;
 const scope=`${range.from} ～ ${range.to}｜學生：${data?.students.find(s=>s.id===student)?.name||'全部'}｜老師：${TEACHER}｜收費狀態：${category===3?'不適用':labels[effectiveStatus]||'全部'}${category===4?'｜教材日期：'+(materialBasis==='purchase'?'購入日期':showMixed?'應收歸屬':'代收學費袋月份'):''}${useIntegrated||billingMode?'｜計費方式：'+(billingMode?billingModeLabel[billingMode]:'全部'):''}${actualCash?'｜依實際付款日期':''}`;
 function openRow(index:number){
  const action=showMixed?rowActions[index]:visibleBags[index];
  if(!action)return;
  if(action.month)onInvoice(action.student,action.month,action.id);
  else setReceivableDetail(action.id);
 }
 function exportCSV(){
  const text=csvText([[title],[scope],['查詢時間',data?.generated_at||''],...((category===3&&c)?[['預定堂數',c.scheduled],['學生請假',c.leave],['本期請假尚待安排補課',c.pending],['完成補課',c.makeup],['額外課程',c.extra],['已授課金額',c.taught],...(showCourseDimensions&&integrated?[['已結清堂數',integrated.course.paid]]:[])]:[]),headers,...rows]);
  const url=URL.createObjectURL(new Blob([text],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`ClassSign_${title}_${range.from}_${range.to}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 }
 return <section className="records reports" aria-label="統計報表">
  <div className="report-intro no-print"><span className="eyebrow">STUDIO REPORTS</span><p>掌握收費與課務，安心安排每一堂課。</p></div>
  <div className="report-tabs no-print" role="tablist" aria-label="報表分類">{titles.map((title,i)=><button key={title} role="tab" id={`report-tab-${i}`} aria-controls="report-panel" tabIndex={category===i?0:-1} onKeyDown={e=>{const next=e.key==='ArrowRight'?(i+1)%titles.length:e.key==='ArrowLeft'?(i+titles.length-1)%titles.length:e.key==='Home'?0:e.key==='End'?titles.length-1:null;if(next!==null){e.preventDefault();setCategory(next);document.getElementById(`report-tab-${next}`)?.focus()}}} aria-selected={category===i} className={category===i?'primary':''} onClick={()=>setCategory(i)}>{i===1&&showMixed?'應收帳款報表':title}</button>)}</div>
  <MobileReportSection title="篩選、匯出與列印"><div className="report-filter-panel no-print"><ReportSectionHeading title="報表篩選" description="選擇期間與學生，再匯出或列印目前結果。"/><div className="filters">
   <label>期間<select aria-label="期間" value={mode} onChange={e=>changePeriod(e.target.value,anchor)}><option value="month">月份</option><option value="quarter">季度</option><option value="year">年度</option><option value="custom">自訂期間</option></select></label>
   {mode!=='custom'&&<label>基準月份<input type="month" required value={anchor} onChange={e=>changePeriod(mode,e.target.value)}/></label>}
   <label>起始日期<input type="date" disabled={mode!=='custom'} value={range.from} onChange={e=>setRange(r=>({...r,from:e.target.value}))}/></label>
   <label>結束日期<input type="date" disabled={mode!=='custom'} value={range.to} onChange={e=>setRange(r=>({...r,to:e.target.value}))}/></label>
   <label>報表學生<select aria-label="報表學生" value={student} onChange={e=>setStudent(e.target.value)}><option value="">全部學生</option>{data?.students.map(s=><option value={s.id} key={s.id}>{s.name}{s.active?'':'（已封存）'}</option>)}</select></label>
   <label>授課老師<select aria-label="授課老師" value="susu" onChange={()=>{}}><option value="susu">{TEACHER}</option></select></label>
   <label>計費方式<select aria-label="計費方式" value={billingMode} onChange={e=>{setBillingMode(e.target.value as ''|BillingMode);setReceivableDetail('')}}><option value="">全部</option><option value="monthly">月繳</option><option value="per_lesson">單堂</option></select></label>
   {category===2&&!showMixed&&<label>收款日期依據<select aria-label="收款日期依據" value={cashBasis} onChange={e=>setCashBasis(e.target.value as typeof cashBasis)}><option value="auto">預設</option><option value="payment">實際付款日期</option><option value="cohort">學費袋月份</option></select></label>}
   {category!==3&&<label>收費狀態<select aria-label="收費狀態" value={effectiveStatus} onChange={e=>setStatus(e.target.value)}><option value="">全部狀態</option>{Object.entries(labels).filter(([key])=>showMixed||key!=='void').map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>}
   {category===4&&<label>教材日期依據<select aria-label="教材日期依據" value={materialBasis} onChange={e=>setMaterialBasis(e.target.value as 'purchase'|'invoice')}><option value="purchase">購入日期（含待代收）</option><option value="invoice">{showMixed?'應收歸屬':'代收學費袋月份'}</option></select></label>}
   <button disabled={loading||!valid} onClick={()=>setRefresh(r=>r+1)}>更新報表</button>
   <button disabled={!report||loading||!valid} onClick={exportCSV}>匯出 CSV</button><button disabled={!report||loading||!valid} onClick={()=>window.print()}>列印報表</button>
  </div></div>
  </MobileReportSection>
  {!valid&&<p role="alert" className="alert">請指定有效起訖日期，起始不可晚於結束，最多十年。</p>}
  {error&&<p role="alert" className="alert">{error}。請確認報表 migration 已套用後再更新。</p>}
  {loading&&<p role="status" className="report-feedback">正在計算報表…</p>}
  {report&&s&&c&&<article className={`report-print ${category===0?'report-overview':useIntegrated?'report-integrated-wide':''}`} id="report-panel" role="tabpanel" aria-labelledby={`report-tab-${category}`}>
   <ReportSectionHeading title={title} description={scope}/><p className="muted report-updated">查詢時間：{new Date(data!.generated_at).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})}（台北時間）</p>
   <MobileReportSection title="查看統計口徑"><p className="report-definition">{useIntegrated?'月繳應收按學費袋月份，單堂應收按課堂日期，教材按所選日期。營運實收按應收歸屬月份，自訂期間包含相交月份。收款日誌按實際付款日期，每筆交易列一次。未收及狀態依查詢當下，包含截至查詢時的收款與沖銷。':'應收依學費袋所屬月份（自訂期間含相交月份）；草稿／作廢不計正式應收。實收依學費袋所屬月份歸屬，含截至查詢時的全部收款與負數沖銷，不依付款日期歸月；草稿／作廢不計實收。未收與收費狀態為查詢當下餘額，並非期末歷史餘額。授課依有效雙簽日期與保存費率。'}</p></MobileReportSection>
   {category===0&&<><div className="metrics"><ReportMetricCard label="本期開立應收" value={cash(s.due)}/><ReportMetricCard label={showMixed?'本期實收淨額（應收歸屬月份）':'本期實收淨額（學費袋月份）'} value={cash(s.cash)}/><ReportMetricCard label={showMixed?'本期未收':'本期學費袋未收'} value={cash(s.outstanding)}/><ReportMetricCard label="目前待抵扣" value={cash(s.credit)} description="不限期間及收費狀態"/></div><p>待補收調整 {cash(s.debit)}；前期未收 {cash(s.priorDebt)}，不重複加到本期應收。</p></>}
   {category===1&&<><div className="metrics"><ReportMetricCard label="正式應收" value={cash(s.due)}/><ReportMetricCard label="已配置收款" value={cash(s.allocated)}/><ReportMetricCard label="尚未收款" value={cash(s.outstanding)}/></div>{!showMixed&&<p className="report-note">已結清 {visibleBags.filter(v=>v.status==='paid').length} 張 · 部分收款 {visibleBags.filter(v=>v.status==='partial').length} 張 · 未收款 {visibleBags.filter(v=>v.status==='unpaid').length} 張</p>}</>}
   {category===2&&<><div className="metrics"><ReportMetricCard label={actualCash?'付款日實收淨額':'學費袋月份實收淨額'} value={cash(cashTotal)}/><ReportMetricCard label="現金" value={cash(netByMethod('cash'))}/><ReportMetricCard label="轉帳" value={cash(netByMethod('transfer'))}/></div><p className="report-note">沖銷是帳務更正，不代表已退款。{actualCash&&' 依實際付款日期列示，單堂分配明細隨原交易呈現。'}{actualCash&&effectiveStatus&&' 狀態符合任一分配時，仍顯示該筆完整付款。'}</p></>}
   {category===3&&<><div className="metrics"><ReportMetricCard label="預定堂數" value={c.scheduled}/><ReportMetricCard label="完成雙簽" value={c.completed}/>{showCourseDimensions&&integrated&&<ReportMetricCard label="已結清堂數" value={integrated.course.paid}/>}<ReportMetricCard label="已授課金額" value={cash(c.taught)}/></div><p>學生請假 {c.leave} 堂 · 本期請假尚待安排補課 {c.pending} 堂 · 完成補課 {c.makeup} 堂 · 額外課程 {c.extra} 堂</p><p>授課老師：{TEACHER}，依工作室目前單一授課老師設定。課務不套用收費狀態。預定堂數含請假及已簽，排除取消，尚未產生的固定課表以唯讀方式展開。</p></>}
   {category===4&&<><p>{showMixed?'月繳教材依整張學費袋是否結清；單堂教材依該筆應收的實際分配金額判定。':'教材狀態依整張學費袋目前餘額，部分付款不分攤至特定教材。這是代收管理，非利潤報表。'}</p><div className="metrics">{materialStates.map(state=><ReportMetricCard key={state} label={state} value={cash(materialRows.filter(m=>m.state===state).reduce((n,m)=>n+m.amount,0))}/>)}</div></>}
   {(category===0||category===1)&&collectionChart}
   {category===2&&<ReportBreakdown title="收款方式淨額" items={breakdown(['cash','transfer'].map(method=>({label:method==='cash'?'現金':'轉帳',amount:netByMethod(method)})))} note={actualCash?'依實際付款日期，包含負數沖銷。':'依學費袋月份歸屬，包含負數沖銷。負數僅顯示數值，不繪製正向長條；非收款占比。'}/>}
   {category===3&&<ReportBreakdown title="課務堂數概況" items={breakdown([{label:'預定堂數',amount:c.scheduled},{label:'完成雙簽',amount:c.completed},{label:'學生請假',amount:c.leave},{label:'尚待安排補課',amount:c.pending},{label:'完成補課',amount:c.makeup},{label:'額外課程',amount:c.extra}],false)} note="各列獨立呈現原有堂數，可能重疊，不應相加或視為完成率。"/>}
   {category===4&&<ReportBreakdown title="教材代收狀態" items={breakdown(materialStates.map(state=>({label:state,amount:materialRows.filter(m=>m.state===state).reduce((n,m)=>n+m.amount,0)})))} note={showMixed?'單堂教材依該項教材的分配判定；月繳教材依整張學費袋。':'依整張學費袋目前餘額判定；已列帳待結清仍不是已收款，非利潤。'}/>}
   <ReportSectionHeading title="報表明細" description={`${rows.length} 筆紀錄 · 金額單位 TWD`}/><details className="mobile-report-details"><summary>查看報表詳情（{rows.length} 筆）</summary>{displayRows.map((row,i)=><section className="mobile-report-card" key={i}>{row.map((value,j)=><p key={j}><span>{displayHeaders[j]}</span><strong>{displayHeaders[j]==='狀態'?<StatusBadge tone={String(value)==='已結清'||String(value)==='整張學費袋結清'?'paid':String(value)==='草稿'?'neutral':'partial'}>{value}</StatusBadge>:displayValue(value,j,i)}</strong></p>)}{category===1&&<button onClick={()=>openRow(i)}>{showMixed&&!rowActions[i]?.month?'查看單堂應收':'開啟學費袋'}</button>}</section>)}</details><div className="report-table"><table><thead><tr>{displayHeaders.map(h=><th scope="col" key={h} className={/金額|收款|未收|數值/.test(h)?'report-number':undefined}>{h}</th>)}{category===1&&<th className="no-print">明細</th>}</tr></thead><tbody>{displayRows.map((row,i)=><tr key={i}>{row.map((v,j)=><td key={j} className={typeof v==='number'?'report-number':/^\d{4}-\d{2}(-\d{2})?$/.test(String(v))?'report-date':undefined}>{displayHeaders[j]==='狀態'?<StatusBadge tone={String(v)==='已結清'||String(v)==='整張學費袋結清'?'paid':String(v)==='草稿'?'neutral':'partial'}>{v}</StatusBadge>:displayValue(v,j,i)}</td>)}{category===1&&<td className="no-print"><button onClick={()=>openRow(i)}>{showMixed&&!rowActions[i]?.month?'查看單堂應收':'開啟學費袋'}</button></td>}</tr>)}</tbody></table></div>{!rows.length&&<p className="empty" role="status">此篩選條件沒有紀錄。</p>}
  </article>}
 {category===1&&selectedReceivable&&integrated&&<div className="overlay no-print"><section className="dialog" role="dialog" aria-modal="true" aria-label="單堂應收明細">
  <div className="row"><h2>單堂應收明細</h2><button onClick={()=>setReceivableDetail('')}>關閉</button></div>
  <p>{selectedReceivable.recognition_day} · {selectedReceivable.label} · {singleStatusLabel[selectedReceivable.status]}</p>
  <p>應收 {cash(selectedReceivable.amount)} · 已配置 {cash(selectedReceivable.paid)} · 未收 {cash(selectedReceivable.balance)}</p>
  <div className="actions">{onSingle&&<button onClick={()=>onSingle(selectedReceivable.student)}>開啟單堂帳款</button>}
   {onLesson&&selectedReceivable.lesson_id&&<button onClick={()=>{setReceivableDetail('');onLesson(selectedReceivable.student,selectedReceivable.lesson_id!)}}>查看簽到</button>}</div>
  <h3>收款分配</h3><ul>{data?.single_transactions?.flatMap(t=>t.allocations.filter(a=>a.receivable_id===selectedReceivable.id).map(a=>
   <li key={t.id}>{t.day} · {t.method==='cash'?'現金':'轉帳'} · {t.reverses?'沖銷':'收款'} · {cash(a.amount)}{t.reversal_reason&&' · '+t.reversal_reason}</li>))}</ul>
  <h3>異動紀錄</h3><ul>{selectedReceivable.audit.map((event,i)=><li key={i}>{new Date(event.created_at).toLocaleString('zh-TW',{timeZone:'Asia/Taipei'})} · {({issue_lesson:'開立課程應收',issue_material:'開立教材應收',attendance_void:'簽到作廢',void_receivable:'作廢應收'} as Record<string,string>)[event.action]??event.action}{event.reason&&' · '+event.reason}</li>)}</ul>
 </section></div>}
 </section>;
}
