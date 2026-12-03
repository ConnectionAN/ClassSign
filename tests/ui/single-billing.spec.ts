import {test,expect} from '@playwright/test';

const student='11111111-1111-4111-8111-111111111111';

for (const width of [390,768,1280]) {
  test(`single billing allocates one payment and reverses it at ${width}px`,async({page},testInfo)=>{
    await page.setViewportSize({width,height:900});
    await page.clock.install({time:new Date('2026-11-12T02:00:00Z')});
    await page.addInitScript(()=>{
      const payload=btoa(JSON.stringify({sub:'teacher',exp:2000000000,role:'authenticated'}));
      localStorage.setItem('sb-classsign-test-auth-token',JSON.stringify({
        access_token:'eyJhbGciOiJIUzI1NiJ9.'+payload+'.test',
        refresh_token:'test',expires_at:2000000000,token_type:'bearer',
        user:{id:'teacher',email:'test@example.invalid',app_metadata:{},user_metadata:{},aud:'authenticated'},
      }));
    });
    const receivables=[
      {id:'course-one',lesson_id:'lesson-one',material_id:null as string|null,recognition_day:'2026-11-04',amount:800,paid:0,state:'active',snapshot:{schedule_mode:'fixed',name:''}},
      {id:'course-two',lesson_id:'lesson-two',material_id:null as string|null,recognition_day:'2026-11-11',amount:800,paid:0,state:'active',snapshot:{schedule_mode:'appointment',name:''}},
    ];
    let materials=[{id:'book',name:'練習教材',amount:350,purchased:'2026-11-10'}];
    const transactions:Record<string,unknown>[]=[];
    const calls:Record<string,unknown>[]=[];
    await page.route('https://classsign-test.invalid/**',async route=>{
      const path=new URL(route.request().url()).pathname;
      let result:unknown=[];
      if(path.endsWith('/teacher_access'))result={user_id:'teacher'};
      if(path.endsWith('/rpc/account_action'))result={user_id:'teacher',is_admin:false,disabled:false,accounts:[]};
      if(path.endsWith('/students'))result=[{id:student,name:'測試學生',fee:800,active:1,created:'2026-10-01'}];
      if(path.endsWith('/rpc/studio_action'))result={sessions:[],slots:[],next:null,pending:[],makeups:[],origins:[],events:[]};
      if(path.endsWith('/rpc/billing_action'))result={invoices:[],items:[],materials:[],payments:[],adjustments:[],pending:[],audit:[],exclusions:[]};
      if(path.endsWith('/rpc/single_billing_action')){
        const body=route.request().postDataJSON().b;
        calls.push(body);
        if(body.action==='issue_material'){
          receivables.push({id:'material',lesson_id:'',material_id:'book',recognition_day:'2026-11-10',amount:350,paid:0,state:'active',snapshot:{schedule_mode:'',name:'練習教材'}});
          materials=[];
          result={id:'material'};
        }else if(body.action==='collect'){
          const allocations=Object.entries(body.allocations).map(([receivable_id,amount])=>({receivable_id,amount:Number(amount)}));
          for(const allocation of allocations)receivables.find(row=>row.id===allocation.receivable_id)!.paid+=allocation.amount;
          transactions.push({...body,id:'receipt',reverses:null,allocations});
          result={id:'receipt'};
        }else if(body.action==='reverse'){
          const first=transactions[0];
          const allocations=(first.allocations as {receivable_id:string;amount:number}[]).map(row=>({...row,amount:-row.amount}));
          for(const allocation of allocations)receivables.find(row=>row.id===allocation.receivable_id)!.paid+=allocation.amount;
          transactions.unshift({...first,id:'reversal',amount:-Number(first.amount),reverses:'receipt',reversal_reason:body.reason,allocations});
          result={id:'reversal'};
        }else result={receivables,materials,transactions,audit:[]};
      }
      await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(result)});
    });

    await page.goto('/');
    await page.getByRole('button',{name:/^學生(?:資料夾)?$/}).filter({visible:true}).click();
    await page.getByRole('button',{name:/測試學生.*堂/}).click();
    await page.getByRole('button',{name:'查看單堂帳款',exact:true}).click();
    const panel=page.getByRole('region',{name:'單堂帳款管理'});
    await expect(panel.getByRole('combobox',{name:'學生',exact:true})).toHaveValue(student);
    await panel.getByRole('button',{name:'列入單堂帳款'}).click();
    await panel.getByRole('checkbox',{name:/11-04.*單堂課程/}).check();
    await panel.getByRole('checkbox',{name:/11-11.*單堂課程/}).check();
    await panel.getByRole('checkbox',{name:/11-10.*練習教材/}).check();
    await expect(panel.getByLabel('實際收款金額')).toHaveValue('1950');
    await panel.getByLabel('實際收款金額').fill('1350');
    await expect(panel.getByRole('button',{name:'確認單堂收款'})).toBeDisabled();
    await panel.getByLabel(/11-11.*分配金額/).fill('200');
    await panel.getByRole('combobox',{name:'本次付款方式'}).selectOption('transfer');
    await panel.getByRole('button',{name:'確認單堂收款'}).click();
    await expect(panel.getByText('已登記收款',{exact:true})).toBeVisible();
    expect(calls.find(call=>call.action==='collect')).toMatchObject({
      amount:1350,method:'transfer',allocations:{'course-one':800,'course-two':200,material:350},
    });
    await expect(panel.locator('.single-billing-line').getByText('部分收款',{exact:true})).toBeVisible();
    await panel.getByText(/2026-11-12 · 轉帳 · \$1,350/).click();
    await expect(panel.getByText('2026-11-10 · 練習教材 · $350')).toBeVisible();
    await page.screenshot({path:testInfo.outputPath(`phase3-${width}.png`)});
    await panel.getByRole('button',{name:'沖銷整筆收款'}).click();
    const dialog=page.getByRole('dialog',{name:'沖銷收款'});
    await dialog.getByLabel('更正原因').fill('付款方式登記錯誤');
    await dialog.getByRole('button',{name:'確認更正'}).click();
    await expect(panel.getByText('已沖銷收款',{exact:true})).toBeVisible();
    await expect(panel.getByText(/-\$1,350 · 沖銷/)).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  });
}
