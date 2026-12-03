import {test,expect,type Page} from '@playwright/test';
const learner='11111111-1111-4111-8111-111111111111',archived='22222222-2222-4222-8222-222222222222';
const day='2026-10-31';
const lesson=(id:string,student:string,minute:number,status='planned')=>({id,student,slot:null,day,original_day:day,minute,duration:30,estimated_fee:900,status,needs_makeup:false,original:null});

async function setup(page:Page){
 await page.clock.install({time:new Date('2026-10-31T02:00:00Z')});
 await page.addInitScript(()=>{
  const payload=btoa(JSON.stringify({sub:'teacher',exp:2000000000,role:'authenticated'}));
  localStorage.setItem('sb-classsign-test-auth-token',JSON.stringify({access_token:'eyJhbGciOiJIUzI1NiJ9.'+payload+'.test',refresh_token:'test',expires_at:2000000000,token_type:'bearer',user:{id:'teacher',email:'test@example.invalid',app_metadata:{},user_metadata:{},aud:'authenticated'}}));
 });
 const students=[{id:learner,active:1,name:'測試在學學生',fee:900},{id:archived,active:0,name:'測試封存學生',fee:900}];
 const sessions=Array.from({length:9},(_,i)=>lesson('active-'+i,learner,480+i*40));
 sessions.push(lesson('arch-signed',archived,530,'signed'),lesson('arch-cancel',archived,550,'cancelled'),lesson('arch-planned',archived,560));
 await page.route('https://classsign-test.invalid/**',async route=>{
  const path=new URL(route.request().url()).pathname;let payload:any=[];
  if(path.endsWith('/teacher_access'))payload={user_id:'teacher'};
  if(path.endsWith('/rpc/account_action'))payload={user_id:'teacher',is_admin:false,disabled:false};
  if(path.endsWith('/students'))payload=students;
  if(path.endsWith('/lesson_records'))payload=[{id:'historic',student:archived,day:'2026-10-23',fee:900,voided:null,created:'2026-10-23T02:00:00Z'}];
  if(path.endsWith('/rpc/billing_action'))payload={invoices:[],items:[],materials:[],payments:[],adjustments:[],pending:[],audit:[],exclusions:[]};
  if(path.endsWith('/rpc/studio_action')){
   const b=route.request().postDataJSON().b;
   if(b.action==='calendar')payload={sessions:sessions.filter(c=>c.day>=b.from&&c.day<=b.to),makeups:[lesson('arch-makeup',archived,600)],pending:[{...lesson('arch-leave',archived,620,'leave'),needs_makeup:true}],origins:[],events:[],slots:[{id:'arch-slot',student:archived,weekday:6,minute:650,duration:30,starts:day,ends:null}]};
   if(b.action==='student_schedule')payload={next:null,slots:[]};
  }
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(payload)});
 });
 await page.goto('/');
 await expect(page.locator('.calendar')).toBeVisible();
}

test('archived rows stay outside the entire calendar while their attendance remains in the student folder',async({page})=>{
 await setup(page);
 const calendar=page.locator('.schedule');
 await expect(calendar.getByRole('button',{name:/測試在學學生/})).toHaveCount(9);
 await expect(calendar.getByText('測試封存學生')).toHaveCount(0);
 await expect(calendar.getByText('目前沒有已安排的補課。')).toBeVisible();
 await expect(calendar.getByText('目前沒有待安排補課。')).toBeVisible();
 await calendar.getByText(/管理固定課表/).click();
 await expect(calendar.getByRole('button',{name:'設定停止日期'})).toHaveCount(0);
 await calendar.getByRole('button',{name:'日檢視',exact:true}).click();
 await expect(calendar.getByRole('button',{name:/測試在學學生/})).toHaveCount(9);
 await expect(calendar.getByText('測試封存學生')).toHaveCount(0);
 await page.getByRole('button',{name:'學生資料夾',exact:true}).click();
 await page.getByLabel('顯示封存學生').check();
 await page.getByRole('button',{name:/測試封存學生/}).click();
 await expect(page.getByRole('button',{name:/2026-10-23.*師生雙方已簽署/})).toBeVisible();
});

test('tablet shows the same nine cards and scrolls the page for both sidebar states',async({page})=>{
 await page.setViewportSize({width:1024,height:768});
 await setup(page);
 for(const action of ['收合功能列','展開功能列']){
  const calendar=page.locator('.calendar.week');
  await expect(calendar.locator(':scope > section')).toHaveCount(7);
  await expect(calendar.getByRole('button',{name:/測試在學學生/})).toHaveCount(9);
  await page.getByRole('button',{name:action,exact:true}).click();
  const dayColumn=calendar.locator(':scope > section').filter({has:page.getByRole('button',{name:/測試在學學生/})});
  await expect(dayColumn.getByRole('button',{name:/測試在學學生/})).toHaveCount(9);
  const cardAndColumn=await dayColumn.evaluate(el=>({bottom:el.getBoundingClientRect().bottom,last:el.querySelector('button:last-of-type')?.getBoundingClientRect().bottom??0,scrollHeight:el.scrollHeight,clientHeight:el.clientHeight}));
  expect(cardAndColumn.last).toBeLessThanOrEqual(cardAndColumn.bottom+1);
  expect(cardAndColumn.scrollHeight).toBeLessThanOrEqual(cardAndColumn.clientHeight+1);
 }
});
