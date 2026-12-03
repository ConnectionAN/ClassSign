import {test, expect} from '@playwright/test';
import type {Session} from '../../src/Schedule';

const student = '11111111-1111-4111-8111-111111111111';
const bookedDay = '2026-12-01';

for (const width of [390,768,1280]) {
  test(`appointment lifecycle at ${width}px`, async ({page}, testInfo) => {
    await page.setViewportSize({width,height:900});
    await page.clock.install({time:new Date('2026-11-12T02:00:00Z')});
    await page.addInitScript(() => {
      const payload = btoa(JSON.stringify({sub:'teacher',exp:2000000000,role:'authenticated'}));
      localStorage.setItem('sb-classsign-test-auth-token',JSON.stringify({
        access_token:'eyJhbGciOiJIUzI1NiJ9.'+payload+'.test',
        refresh_token:'test',expires_at:2000000000,token_type:'bearer',
        user:{id:'teacher',email:'test@example.invalid',app_metadata:{},user_metadata:{},aud:'authenticated'},
      }));
    });
    let session: Session | undefined;
    const events: unknown[] = [];
    const students = [
      {id:student,name:'測試學生',fee:800,active:1,created:'2026-10-01'},
      {id:'22222222-2222-4222-8222-222222222222',name:'固定月繳學生',fee:850,active:1,created:'2026-10-01'},
    ];
    await page.route('https://classsign-test.invalid/**',async route => {
      const path = new URL(route.request().url()).pathname;
      let status = 200;
      let result: unknown = [];
      if (path.endsWith('/teacher_access')) result = {user_id:'teacher'};
      if (path.endsWith('/rpc/account_action')) result = {user_id:'teacher',is_admin:false,disabled:false,accounts:[]};
      if (path.endsWith('/students')) result = students;
      if (path.endsWith('/rpc/studio_action')) {
        const body = route.request().postDataJSON().b;
        result = {
          sessions:session && session.day>=body.from && session.day<=body.to ? [session] : [],
          slots:[], next:session?.status==='planned' ? {...session,source:'appointment'} : null,
          pending:[], makeups:[], origins:[], events,
        };
      }
      if (path.endsWith('/rpc/billing_action')) {
        result = {invoices:[],items:[],materials:[],payments:[],adjustments:[],pending:[],audit:[],exclusions:[]};
      }
      if (path.endsWith('/rpc/appointment_action')) {
        const body = route.request().postDataJSON().b;
        if (body.action==='options') {
          result = body.day>=bookedDay ? [{id:student,duration:45}] : [];
        } else if (body.minute===540) {
          status = 400;
          result = {message:'課程時段重疊'};
        } else {
          const previous = session;
          session = body.action==='cancel' && previous
            ? {...previous,status:'cancelled',booking_version:3}
            : {id:body.session,student,slot:null,original:null,original_day:previous?.original_day??body.day,
              day:body.day,minute:body.minute,duration:body.duration,estimated_fee:800,status:'planned',
              needs_makeup:false,booking_source:'appointment',booking_note:body.note,booking_version:previous ? 2 : 1};
          events.push({id:String(events.length),session:session.id,action:'appointment_'+body.action,
            created:'2026-11-12T02:00:00Z',before_data:previous,after_data:session});
          result = session;
        }
      }
      await route.fulfill({status,contentType:'application/json',body:JSON.stringify(result)});
    });

    await page.goto('/');
    await page.getByRole('button',{name:'＋ 預約單堂課',exact:true}).click();
    const form = page.getByRole('dialog',{name:'預約單堂課'});
    await expect(form.getByRole('status')).toContainText('沒有適用');
    await form.getByLabel('預約日期').fill(bookedDay);
    await form.getByLabel('學生').selectOption(student);
    await expect(form.getByLabel('課程長度（分鐘）')).toHaveValue('45');
    await form.getByLabel('預約備註').fill('準備第一冊練習曲');
    await form.getByRole('button',{name:'儲存預約'}).click();
    await expect(form.getByRole('alert')).toContainText('課程時段重疊');
    await form.getByLabel('開始時間').fill('10:30');
    await form.getByRole('button',{name:'儲存預約'}).click();
    const booked = page.getByRole('button',{name:/10:30–11:15.*單堂預約/});
    await booked.click();
    const detail = page.getByRole('dialog',{name:'課務操作'});
    await expect(detail).toContainText('準備第一冊練習曲');
    await expect(detail.getByRole('button',{name:'開啟師生簽到'})).toBeDisabled();
    const originalId = session?.id;
    await detail.getByRole('button',{name:'預約改期'}).click();
    const edit = page.getByRole('dialog',{name:'預約改期'});
    await edit.getByLabel('預約日期').fill('2026-12-09');
    await edit.getByLabel('開始時間').fill('11:00');
    await edit.getByRole('button',{name:'儲存預約'}).click();
    await page.getByRole('button',{name:/11:00–11:45.*單堂預約/}).click();
    expect(session?.id).toBe(originalId);
    await expect(detail).toContainText('原排日期：2026-12-01');
    await expect(detail).toContainText('原時間 2026-12-01 10:30');
    await page.screenshot({path:testInfo.outputPath(`phase2-${width}.png`)});
    await detail.getByRole('button',{name:'取消預約',exact:true}).click();
    await detail.getByRole('button',{name:'確認取消預約'}).click();
    await expect(page.getByRole('button',{name:/11:00–11:45.*已取消.*單堂預約/})).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
