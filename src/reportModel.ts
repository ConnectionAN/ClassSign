export type Student={id:string;name:string;active:number};
export type Invoice={id:string;student:string;student_name:string;month:string;state:string};
export type Item={invoice:string;amount:number;posted:boolean;kind:string;material:string|null;adjustment:string|null;source_session?:string|null};
export type Payment={id:string;invoice:string;amount:number;day:string;method:string;reverses:string|null;notes:string};
export type Adjustment={id:string;student:string;amount:number;eligible:string};
export type BillingMode='monthly'|'per_lesson';
type CourseDimensions={billing_mode?:BillingMode;schedule_source?:string;billing_session?:string|null};
export type Material={id:string;student:string;name:string;purchased:string;quantity:number;unit_price:number;cancelled:boolean;billing_mode?:BillingMode};
export type Lesson={id:string;student:string;day:string;fee:number;session:string|null;voided:string|null}&CourseDimensions;
export type Session={id:string;student:string;day:string;status:string;original:string|null;slot:string|null;needs_makeup:boolean}&CourseDimensions;
export type Receivable={id:string;student:string;lesson_id:string|null;material_id:string|null;recognition_day:string;
 amount:number;state:'active'|'correction'|'void';label:string|null;schedule_mode:string|null;
 audit:{action:string;reason:string|null;created_at:string}[]};
export type SingleTransaction={id:string;student:string;amount:number;method:string;day:string;notes:string;reverses:string|null;
 reversal_reason:string|null;allocations:{receivable_id:string;amount:number}[]};
export type Snapshot={generated_at:string;students:Student[];invoices:Invoice[];items:Item[];payments:Payment[];adjustments:Adjustment[];
 materials:Material[];lessons:Lesson[];sessions:Session[];pending:string[];
 has_single?:boolean;single_receivables?:Receivable[];single_transactions?:SingleTransaction[]};
export type Filters={from:string;to:string;student:string;status:string;materialBasis:'purchase'|'invoice'};
export const TEACHER='蘇蘇老師';
export const sum=(xs:number[])=>xs.reduce((a,b)=>a+b,0);
export function periodRange(mode:string,anchor:string){
 const [y,m]=anchor.split('-').map(Number);
 const start=mode==='year'?1:mode==='quarter'?Math.floor((m-1)/3)*3+1:m;
 const end=start+(mode==='year'?12:mode==='quarter'?3:1);
 return {from:`${y}-${String(start).padStart(2,'0')}-01`,to:new Date(Date.UTC(y,end-1,0)).toISOString().slice(0,10)};
}
export const statusLabel:Record<string,string>={draft:'草稿',void:'作廢',paid:'已結清',partial:'部分收款',unpaid:'未收款'};
function invoiceBalances(data:Snapshot) {
 const amounts=new Map<string,number>(),payments=new Map<string,number>();
 for(const item of data.items)amounts.set(item.invoice,(amounts.get(item.invoice)??0)+Number(item.amount));
 for(const payment of data.payments)payments.set(payment.invoice,(payments.get(payment.invoice)??0)+Number(payment.amount));
 return data.invoices.map(invoice=>{
  const total=amounts.get(invoice.id)??0,paid=payments.get(invoice.id)??0;
  const status=invoice.state!=='issued'?invoice.state:paid>=total?'paid':paid>0?'partial':'unpaid';
  return {...invoice,total,paid,balance:Math.max(0,total-paid),status};
 });
}
export function buildReports(d:Snapshot,f:Filters){
 const within=(day:string)=>day>=f.from&&day<=f.to;
 const studentOK=(id:string)=>!f.student||f.student===id;
 const name=(id:string)=>d.students.find(s=>s.id===id)?.name||'歷史學生';
 const invoices=invoiceBalances(d);
 const invoiceOK=(v:typeof invoices[number])=>studentOK(v.student)&&(!f.status||v.status===f.status);
 // A billing month is a cohort: a custom range includes each intersected month once.
 const inMonth=(month:string)=>month.slice(0,7)>=f.from.slice(0,7)&&month.slice(0,7)<=f.to.slice(0,7);
 const bags=invoices.filter(v=>invoiceOK(v)&&inMonth(v.month));
 const official=bags.filter(v=>v.state==='issued');
 const receipts=d.payments.flatMap(p=>{
  const v=invoices.find(v=>v.id===p.invoice);
  // Attribute all net receipts to the issued invoice month, including cross-month reversals.
  return v&&v.state==='issued'&&invoiceOK(v)&&inMonth(v.month)?[{...p,student_name:v.student_name,month:v.month,status:v.status}]:[];
 });
 const adjustments=d.adjustments.filter(a=>studentOK(a.student)).map(a=>({...a,
  remaining:Number(a.amount)+sum(d.items.filter(i=>i.posted&&i.adjustment===a.id).map(i=>Number(i.amount)))
 }));
 // Net by student BEFORE clamping: restored leave adds compensating negative entitlement.
 const creditStudents=d.students.filter(s=>studentOK(s.id)).map(s=>{
  const net=sum(adjustments.filter(a=>a.student===s.id).map(a=>a.remaining));
  return {name:s.name,credit:Math.max(0,net),debit:Math.max(0,-net)};
 });
 const materials=d.materials.filter(m=>!m.cancelled&&studentOK(m.student)).flatMap(m=>{
  const item=d.items.find(i=>i.material===m.id&&i.posted);
  const bag=item?invoices.find(v=>v.id===item.invoice&&v.state==='issued'):undefined;
  const state=bag?(bag.balance===0?'整張學費袋結清':'已列帳待結清'):'待代收';
  if(f.materialBasis==='purchase'?!within(m.purchased):!bag||!inMonth(bag.month))return [];
  if(f.status&&(!bag||bag.status!==f.status))return [];
  return [{...m,student_name:name(m.student),amount:item?Number(item.amount):m.quantity*m.unit_price,state,month:bag?.month||'尚未列帳'}];
 });
 const lessons=d.lessons.filter(l=>!l.voided&&within(l.day)&&studentOK(l.student));
 const sessions=d.sessions.filter(c=>within(c.day)&&studentOK(c.student)&&c.status!=='cancelled');
 const course={scheduled:sessions.length,completed:lessons.length,taught:sum(lessons.map(l=>Number(l.fee))),
  leave:sessions.filter(c=>c.status==='leave').length,pending:sessions.filter(c=>d.pending.includes(c.id)).length,
  makeup:lessons.filter(l=>d.sessions.some(c=>c.id===l.session&&c.original)).length,
  extra:sessions.filter(c=>!c.slot&&!c.original).length};
 return {bags,receipts,materials,lessons,course,creditStudents,
  summary:{due:sum(official.map(v=>v.total)),allocated:sum(official.map(v=>v.paid)),
   outstanding:sum(official.map(v=>v.balance)),cash:sum(receipts.map(p=>Number(p.amount))),
   priorDebt:sum(invoices.filter(v=>invoiceOK(v)&&v.state==='issued'&&v.month.slice(0,7)<f.from.slice(0,7)).map(v=>v.balance)),
   credit:sum(creditStudents.map(s=>s.credit)),debit:sum(creditStudents.map(s=>s.debit))},
  name};
}
export function csvText(rows:(string|number)[][]){
 return '\uFEFF'+rows.map(row=>row.map(value=>{
  const s=String(value);return '"'+(/^[\s]*[=+@-]/.test(s)?"'"+s:s).replace(/"/g,'""')+'"';
 }).join(',')).join('\r\n');
}

export const billingModeLabel = {monthly:'月繳',per_lesson:'單堂'};
export const sourceLabel:Record<string,string> = {
  fixed:'固定週課',appointment:'單堂預約',oneoff:'臨時加課',moved:'調課',makeup:'補課',legacy:'歷史簽到',
};
export const singleStatusLabel:Record<string,string> = {...statusLabel,correction:'待更正',void:'已作廢'};

export function buildIntegratedReports(data:Snapshot,filters:Filters,mode:''|BillingMode) {
  const {from,to,student,status,materialBasis}=filters;
  const within=(day:string)=>day>=from&&day<=to;
  const inMonth=(day:string)=>day.slice(0,7)>=from.slice(0,7)&&day.slice(0,7)<=to.slice(0,7);
  const studentOK=(id:string)=>!student||id===student;
  const includeMonthly=mode!=='per_lesson',includeSingle=mode!=='monthly';
  const nameById=new Map(data.students.map(person=>[person.id,person.name]));
  const name=(id:string)=>nameById.get(id)??'歷史學生';
  const postedMaterials=new Set(data.items.filter(item=>item.posted&&item.material).map(item=>item.material));
  const transactions=data.single_transactions??[];
  const net=new Map<string,number>();
  for(const transaction of transactions) {
    for(const allocation of transaction.allocations) {
      net.set(allocation.receivable_id,(net.get(allocation.receivable_id)??0)+Number(allocation.amount));
    }
  }
  const receivables=(data.single_receivables??[]).map(item=>{
    const paid=net.get(item.id)??0;
    const balance=item.state==='void'?0:Math.max(0,Number(item.amount)-paid);
    const state=item.state!=='active'?item.state:balance===0?'paid':paid>0?'partial':'unpaid';
    const label=item.material_id?item.label??'教材':'單堂課程';
    return {...item,paid,balance,status:state,label};
  });
  const byReceivable=new Map(receivables.map(item=>[item.id,item]));
  const singleMaterial=new Map(receivables.filter(item=>item.material_id&&item.state!=='void').map(item=>[item.material_id,item]));
  const modeOK=(value?:BillingMode)=>!mode||mode===(value??'monthly');
  const monthly=buildReports({...data,materials:data.materials.filter(m=>
    postedMaterials.has(m.id)||(!singleMaterial.has(m.id)&&m.billing_mode!=='per_lesson')
  )},filters);
  const invoices=new Map(invoiceBalances(data).map(invoice=>[invoice.id,invoice]));
  const lessonSources=new Map(data.sessions.map(session=>[session.id,session]));
  const singleOK=(item:typeof receivables[number])=>studentOK(item.student)&&(!status||item.status===status);
  const single=includeSingle?receivables.filter(item=>singleOK(item)&&within(item.recognition_day)):[];
  const official=single.filter(item=>item.state!=='void');
  const singleCohort=includeSingle?receivables.filter(item=>singleOK(item)&&item.state!=='void'&&inMonth(item.recognition_day)):[];
  const singleSummary={
    due:sum(official.map(item=>Number(item.amount))),
    allocated:sum(official.map(item=>item.paid)),
    outstanding:sum(official.map(item=>item.balance)),
    cash:sum(singleCohort.map(item=>item.paid)),
    priorDebt:includeSingle?sum(receivables.filter(item=>singleOK(item)&&item.state!=='void'&&item.recognition_day<from).map(item=>item.balance)):0,
  };
  const summary={
    due:(includeMonthly?monthly.summary.due:0)+singleSummary.due,
    allocated:(includeMonthly?monthly.summary.allocated:0)+singleSummary.allocated,
    outstanding:(includeMonthly?monthly.summary.outstanding:0)+singleSummary.outstanding,
    cash:(includeMonthly?monthly.summary.cash:0)+singleSummary.cash,
    priorDebt:(includeMonthly?monthly.summary.priorDebt:0)+singleSummary.priorDebt,
    credit:includeMonthly?monthly.summary.credit:0,debit:includeMonthly?monthly.summary.debit:0,
  };

  const receiptParts=(transaction:typeof transactions[number])=>transaction.allocations.map(allocation=>{
    const item=byReceivable.get(allocation.receivable_id);
    return {...allocation,day:item?.recognition_day??'',label:item?.label??'應收'};
  });
  const receipts=[
    ...(includeMonthly?data.payments.flatMap(payment=>{
      const invoice=invoices.get(payment.invoice);
      if(!invoice||!studentOK(invoice.student)||invoice.state==='draft'||!within(payment.day)||(status&&invoice.status!==status))return [];
      return [{id:payment.id,day:payment.day,student_name:invoice.student_name,method:payment.method,
        reverses:payment.reverses,amount:Number(payment.amount),notes:payment.notes,
        mode:'monthly' as const,period:invoice.month.slice(0,7),parts:[]}];
    }):[]),
    ...(includeSingle?transactions.filter(transaction=>
      studentOK(transaction.student)&&within(transaction.day)&&(!status||transaction.allocations.some(allocation=>
        byReceivable.get(allocation.receivable_id)?.status===status))
    ).map(transaction=>{
      const parts=receiptParts(transaction);
      return {id:transaction.id,day:transaction.day,student_name:name(transaction.student),method:transaction.method,
        reverses:transaction.reverses,amount:Number(transaction.amount),notes:transaction.reversal_reason??transaction.notes,
        mode:'per_lesson' as const,period:[...new Set(parts.map(part=>part.day.slice(0,7)).filter(Boolean))].sort().join('、'),parts};
    }):[]),
  ].sort((a,b)=>a.day.localeCompare(b.day)||a.id.localeCompare(b.id));

  const materials=[
    ...(includeMonthly?monthly.materials.map(item=>({...item,mode:'monthly' as const,paid:null as number|null,
      balance:null as number|null})):[]),
    ...(includeSingle?data.materials.flatMap(material=>{
      if(material.cancelled||!studentOK(material.student)||postedMaterials.has(material.id))return [];
      const item=singleMaterial.get(material.id);
      if(!item&&material.billing_mode!=='per_lesson')return [];
      if(materialBasis==='purchase'?!within(material.purchased):!item||!within(item.recognition_day))return [];
      if(status&&item?.status!==status)return [];
      return [{...material,student_name:name(material.student),mode:'per_lesson' as const,
        amount:item?Number(item.amount):material.quantity*material.unit_price,
        paid:item?.paid??null,balance:item?.balance??null,month:item?.recognition_day??'尚未列帳',
        state:item?(item.status==='paid'?'單堂教材已結清':item.status==='partial'?'單堂教材部分收款':
          item.status==='correction'?'單堂教材待更正':'單堂教材待收款'):'待代收'}];
    }):[]),
  ];
  const sessions=data.sessions.filter(session=>within(session.day)&&studentOK(session.student)&&
    modeOK(session.billing_mode)&&session.status!=='cancelled');
  const paidLessonIds=new Set(receivables.filter(item=>item.state==='active'&&item.status==='paid').map(item=>item.lesson_id));
  const paidSessions=new Set(data.items.filter(item=>item.posted&&item.kind==='tuition'&&item.source_session&&
    invoices.get(item.invoice)?.status==='paid').map(item=>item.source_session));
  const lessons=data.lessons.filter(lesson=>!lesson.voided&&within(lesson.day)&&studentOK(lesson.student)&&modeOK(lesson.billing_mode))
    .map(lesson=>{
      const session=lesson.session?lessonSources.get(lesson.session):undefined;
      const mode=lesson.billing_mode??session?.billing_mode??'monthly';
      return {...lesson,mode,source:lesson.schedule_source??session?.schedule_source??(session?.original?'makeup':'legacy'),
        paid:mode==='per_lesson'?paidLessonIds.has(lesson.id):paidSessions.has(lesson.billing_session??session?.billing_session??lesson.session)};
    });
  const pending=new Set(data.pending);
  const course={scheduled:sessions.length,completed:lessons.length,paid:lessons.filter(lesson=>lesson.paid).length,
    taught:sum(lessons.map(lesson=>Number(lesson.fee))),leave:sessions.filter(session=>session.status==='leave').length,
    pending:sessions.filter(session=>pending.has(session.id)).length,makeup:lessons.filter(lesson=>lesson.source==='makeup').length,
    extra:sessions.filter(session=>!session.slot&&!session.original).length};
  return {monthly,single,summary,singleSummary,receipts,materials,lessons,course,name,
    receiptTotal:sum(receipts.map(receipt=>receipt.amount)),
    receiptParts,
  };
}
