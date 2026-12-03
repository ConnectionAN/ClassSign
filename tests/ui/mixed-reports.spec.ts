import {test,expect} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {setup} from './report-fixture';

const data=JSON.parse(readFileSync('tests/fixtures/mixed-report.json','utf8'));

for(const width of [390,768,1280]){
 test(`five mixed reports at ${width}px`,async({page,browserName},testInfo)=>{
  await page.setViewportSize({width,height:900});
  await setup(page,false,false,data);
  await expect(page.getByRole('tab',{name:'應收帳款報表'})).toBeVisible();
  if(width<768)await page.getByText('篩選、匯出與列印',{exact:true}).click();
  const month=page.getByLabel('基準月份');
  await month.fill('2026-11');
  const panel=page.getByRole('tabpanel');
  const metrics=panel.locator('.metrics');
  await expect(metrics).toContainText('NT$2,750');
  await expect(metrics).toContainText('NT$2,600');
  await expect(metrics).toContainText('NT$150');
  const screenshotStyle='.mobile-navigation{visibility:hidden}';
  await panel.screenshot({path:testInfo.outputPath(`phase4-${width}-overview.png`),style:screenshotStyle});

  async function details(){
   const mobile=panel.locator('.mobile-report-details');
   if(!(await mobile.isVisible()))return panel.locator('.report-table');
   if(await mobile.getAttribute('open')===null)await mobile.locator('summary').click();
   return mobile;
  }
  await page.getByRole('tab',{name:'應收帳款報表'}).click();
  await (await details()).getByRole('button',{name:'查看單堂應收'}).first().click();
  const dialog=page.getByRole('dialog',{name:'單堂應收明細'});
  await expect(dialog).toContainText('NT$800');
  await expect(dialog).toContainText('開立課程應收');
  await expect(dialog.getByRole('button',{name:'查看簽到'})).toBeVisible();
  await dialog.getByRole('button',{name:'關閉'}).click();

  await page.getByRole('tab',{name:'教材代收報表'}).click();
  const materials=await details();
  await expect(materials).toContainText('整張學費袋結清');
  await expect(materials).toContainText('單堂教材部分收款');
  await expect(materials).toContainText('NT$150');
  await page.getByRole('tab',{name:'課務統計'}).click();
  await expect(metrics).toContainText('已結清堂數');
  await expect(await details()).toContainText('單堂預約');
  await expect(await details()).toContainText('固定週課');

  await page.getByRole('tab',{name:'實際收款報表'}).click();
  await expect(metrics).toContainText('付款日實收淨額');
  await expect(panel).toContainText('0 筆紀錄');
  await month.fill('2026-12');
  await expect(metrics).toContainText('NT$1,200');
  const journal=await details();
  await expect(journal).toContainText('2026-11、2026-12');
  await expect(journal).toContainText('2026-11-10 單堂教材 NT$200');
  await expect(journal).toContainText('2026-12-02 單堂課程 NT$200');
  await expect(panel).toContainText('1 筆紀錄');
  await panel.screenshot({path:testInfo.outputPath(`phase4-${width}-receipt.png`),style:screenshotStyle});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  const pending=page.waitForEvent('download');
  await page.getByRole('button',{name:'匯出 CSV'}).click();
  const csv=readFileSync((await (await pending).path())!,'utf8');
  expect(csv.match(/"2026-12-05"/g)).toHaveLength(1);
  expect(csv).toContain('"1200"');
  expect(csv).toContain('單堂教材 NT$200');
  await page.emulateMedia({media:'print'});
  await expect(panel.locator('.report-table tbody tr')).toHaveCount(1);
  await expect(panel.locator('.report-table')).toBeVisible();
  if(width===1280&&browserName==='chromium')await page.pdf({path:testInfo.outputPath('mixed-receipt-A4.pdf'),format:'A4'});
  await page.emulateMedia({media:'screen'});

  await page.getByRole('combobox',{name:'計費方式'}).selectOption('monthly');
  await month.fill('2026-10');
  await expect(metrics).toContainText('NT$1,600');
  await page.getByRole('combobox',{name:'收款日期依據'}).selectOption('cohort');
  await expect(metrics).toContainText('學費袋月份實收淨額');
  await expect(panel).toContainText('0 筆紀錄');
 });
}
