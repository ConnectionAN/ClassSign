import {billingModeLabel,singleStatusLabel,sourceLabel,statusLabel,TEACHER,type buildIntegratedReports} from './reportModel';

type Integrated = ReturnType<typeof buildIntegratedReports>;
type Cell = string|number;
export type ReportAction = {student:string;id:string;month?:string};

export function integratedReportRows(category:number, report:Integrated, includeMonthly:boolean) {
  const {summary:s,course:c}=report;
  let headers:string[]=[];
  let rows:Cell[][]=[];
  let actions:ReportAction[]=[];
  switch(category) {
    case 0:
      headers=['統計項目','數值（TWD／堂）'];
      rows=[
        ['本期正式應收',s.due],['本期已配置收款（截至查詢時）',s.allocated],
        ['本期未收（截至查詢時）',s.outstanding],['本期實收淨額（應收歸屬月份）',s.cash],
        ['前期未收（截至查詢時）',s.priorDebt],['目前待抵扣（不限期間）',s.credit],
        ['目前待補收調整（不限期間）',s.debit],['完成雙簽堂數',c.completed],
        ['已授課金額（簽到快照）',c.taught],
        ...(includeMonthly?[['月繳正式應收',report.monthly.summary.due],['月繳實收淨額',report.monthly.summary.cash]]:[]),
        ['單堂正式應收',report.singleSummary.due],['單堂實收淨額',report.singleSummary.cash],
        ['教材待代收金額',report.materials.filter(item=>item.state==='待代收').reduce((total,item)=>total+item.amount,0)],
        ['單堂教材未收金額',report.materials.filter(item=>item.mode==='per_lesson').reduce((total,item)=>total+(item.balance??0),0)],
      ];
      break;
    case 1: {
      headers=['學生','計費方式','應收歸屬','項目','狀態','應收金額','已配置收款','未收'];
      const monthly=includeMonthly?report.monthly.bags.filter(invoice=>invoice.state!=='void'):[];
      rows=[
        ...monthly.map(invoice=>[invoice.student_name,'月繳',invoice.month.slice(0,7),'學費袋',
          statusLabel[invoice.status],invoice.total,invoice.paid,invoice.balance]),
        ...report.single.map(item=>[report.name(item.student),'單堂',item.recognition_day,item.label,
          singleStatusLabel[item.status],Number(item.amount),item.paid,item.balance]),
      ];
      actions=[
        ...monthly.map(invoice=>({student:invoice.student,id:invoice.id,month:invoice.month})),
        ...report.single.map(item=>({student:item.student,id:item.id})),
      ];
      break;
    }
    case 2:
      headers=['付款日期','學生','計費方式','配置歸屬月份','方式','類型','金額','備註','單堂付款分配'];
      rows=report.receipts.map(receipt=>[receipt.day,receipt.student_name,billingModeLabel[receipt.mode],receipt.period,
        receipt.method==='cash'?'現金':'轉帳',receipt.reverses?'沖銷（非退款證明）':'收款',receipt.amount,receipt.notes,
        receipt.parts.map(part=>`${part.day} ${part.label} NT$${Number(part.amount).toLocaleString('zh-TW')}`).join('；')]);
      break;
    case 3:
      headers=['日期','學生','授課老師','簽到金額','排課來源','計費方式','收款狀態'];
      rows=report.lessons.map(lesson=>[lesson.day,report.name(lesson.student),TEACHER,lesson.fee,
        sourceLabel[lesson.source]??sourceLabel.legacy,billingModeLabel[lesson.mode],lesson.paid?'已結清':'未結清']);
      break;
    case 4:
      headers=['學生','教材','數量','購入日期','計費方式','應收歸屬','代收金額','狀態','已配置收款','未收'];
      rows=report.materials.map(item=>[item.student_name,item.name,item.quantity,item.purchased,billingModeLabel[item.mode],
        item.month==='尚未列帳'?item.month:item.mode==='monthly'?item.month.slice(0,7):item.month,
        item.amount,item.state,item.paid??'—',item.balance??'—']);
      break;
  }
  return {headers,rows,actions};
}
