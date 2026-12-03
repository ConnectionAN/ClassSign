import {test, expect} from '@playwright/test';

const student = '11111111-1111-4111-8111-111111111111';

for (const width of [390, 768, 1280]) {
  test(`student policy can schedule a mode and dated rate at ${width}px`, async ({page}, testInfo) => {
    await page.setViewportSize({width, height: 900});
    await page.clock.install({time: new Date('2026-11-12T02:00:00Z')});
    await page.addInitScript(() => {
      const payload = btoa(JSON.stringify({sub:'teacher', exp:2000000000, role:'authenticated'}));
      localStorage.setItem('sb-classsign-test-auth-token', JSON.stringify({
        access_token:'eyJhbGciOiJIUzI1NiJ9.'+payload+'.test',
        refresh_token:'test', expires_at:2000000000, token_type:'bearer',
        user:{id:'teacher', email:'test@example.invalid', app_metadata:{}, user_metadata:{}, aud:'authenticated'},
      }));
    });
    const policies: Record<string, unknown>[] = [];
    const rates: Record<string, unknown>[] = [];
    const calls: Record<string, unknown>[] = [];
    await page.route('https://classsign-test.invalid/**', async route => {
      const path = new URL(route.request().url()).pathname;
      let result: unknown = [];
      if (path.endsWith('/teacher_access')) result = {user_id:'teacher'};
      if (path.endsWith('/rpc/account_action')) result = {user_id:'teacher', is_admin:false, disabled:false, accounts:[]};
      if (path.endsWith('/students')) result = [{id:student, name:'測試學生', fee:800, active:1, created:'2026-10-01'}];
      if (path.endsWith('/rpc/studio_action')) {
        result = {sessions:[], slots:[], next:null, pending:[], makeups:[], origins:[], events:[]};
      }
      if (path.endsWith('/rpc/billing_action')) {
        result = {invoices:[], items:[], materials:[], payments:[], adjustments:[], pending:[], audit:[], exclusions:[]};
      }
      if (path.endsWith('/rpc/student_policy_action')) {
        const body = route.request().postDataJSON().b;
        calls.push(body);
        if (body.action === 'save_policy') {
          const policy = {...body, id:'policy-1'};
          policies.unshift(policy);
          if (body.billing_mode === 'per_lesson') rates.unshift({id:'rate-1', effective_from:body.effective_from, amount:800});
          result = policy;
        } else if (body.action === 'save_rate') {
          const rate = {...body, id:'rate-2'};
          rates.unshift(rate);
          result = rate;
        } else {
          result = {today:'2026-11-12', next_month:'2026-12-01', latest_issued_month:'2026-12-01', policies, rates};
        }
      }
      await route.fulfill({status:200, contentType:'application/json', body:JSON.stringify(result)});
    });

    await page.goto('/');
    await page.getByRole('button', {name:/^學生(?:資料夾)?$/}).filter({visible:true}).click();
    await page.getByRole('button', {name:/測試學生.*堂/}).click();
    await page.getByText('課程與收費設定', {exact:true}).click();
    const panel = page.locator('.student-billing-policy');
    await expect(panel).toContainText('月份預收');
    await panel.getByRole('button', {name:'新增生效設定'}).click();
    await panel.getByLabel('排課方式').selectOption('appointment');
    await expect(panel.getByLabel('收費方式')).toHaveValue('per_lesson');
    await expect(panel.getByLabel('生效日期')).toHaveValue('2027-01-01');
    await panel.getByLabel('預設課程長度（分鐘）').fill('45');
    await panel.getByLabel('設定備註').fill('依學生時間安排');
    await panel.getByRole('button', {name:'儲存設定'}).click();
    await expect(panel.getByRole('status')).toHaveText('課程與收費設定已儲存');
    await expect(panel).toContainText('2027-01-01 起');
    expect(calls.find(call => call.action === 'save_policy')).toMatchObject({
      student, schedule_mode:'appointment', billing_mode:'per_lesson', effective_from:'2027-01-01', default_duration:45,
    });
    await panel.getByRole('button', {name:'新增單堂費率'}).click();
    await expect(panel.getByLabel('單堂費率（TWD）')).toHaveValue('800');
    await panel.getByLabel('單堂費率（TWD）').fill('950');
    await panel.getByRole('button', {name:'儲存費率'}).click();
    await expect(panel.getByRole('status')).toHaveText('單堂費率已儲存');
    expect(calls.find(call => call.action === 'save_rate')).toMatchObject({amount:950, expected_rate:'rate-1'});
    await panel.getByText('設定與費率歷史', {exact:true}).click();
    await expect(panel).toContainText('單堂費率 $950');
    await expect(panel).toContainText('單堂費率 $800');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({path: testInfo.outputPath(`phase1-${width}.png`)});
  });
}
