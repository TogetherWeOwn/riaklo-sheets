import assert from 'node:assert/strict';
import { cellText } from '../src/lib/formulas.ts';
import { assertFocused, downloadWithKeyboard, runEditorAudit, tabTo } from './a11y-site.mjs';
import { crateResults } from './crate-results.mjs';

await runEditorAudit(async ({ page, context, open, audit, holdNextSave }) => {
  const grid = page.getByRole('grid', { name: 'Sheet cells' });
  const cell = address => grid.locator('[data-cell="' + address + '"]');
  const field = address => grid.getByRole('textbox', { name: 'Cell ' + address, exact: true });
  const status = text => page.getByRole('status').filter({ hasText: text });
  const create = page.getByRole('button', { name: 'Create sheet', exact: true });
  const save = page.getByRole('button', { name: 'Save changes', exact: true });
  const exportGrid = page.getByRole('button', { name: 'Export grid CSV', exact: true });

  async function assertVisibleCell(address) {
    assert.equal(await cell(address).evaluate(el => {
      const viewport = el.closest('.viewport').getBoundingClientRect();
      const rowHeader = el.parentElement.querySelector('th').getBoundingClientRect();
      const columnHeader = el.closest('table').querySelector('thead').getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return rect.left >= rowHeader.right - 1 && rect.right <= viewport.right
        && rect.top >= viewport.top + columnHeader.height - 1 && rect.bottom <= viewport.bottom;
    }), true, `Sticky headers must leave the focused cell ${address} visible`);
  }

  await page.waitForFunction(() => document.querySelector('[data-cell="A1"]')?.tabIndex === 0);
  await audit('Empty sheet');
  await tabTo(page, cell('A1'));
  await page.keyboard.press('Enter');
  await assertFocused(field('A1'));
  await page.keyboard.insertText('41');
  await page.keyboard.press('ArrowLeft');
  await assertFocused(field('A1'));
  await page.keyboard.press('Enter');
  await assertFocused(cell('A1'));

  await page.keyboard.press('ArrowRight');
  await assertFocused(cell('B1'));
  await page.keyboard.press('F2');
  await page.keyboard.insertText('=SUM(A1,1)');
  await page.keyboard.press('Enter');
  await assertFocused(cell('B1'));
  assert.equal(await field('B1').inputValue(), '42');

  await page.keyboard.press('Enter');
  assert.equal(await field('B1').inputValue(), '=SUM(A1,1)');
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('=B1');
  await status(/formula errors/).waitFor();
  assert.equal(await field('B1').getAttribute('aria-invalid'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await field('B1').inputValue(), '42');
  await page.keyboard.press('End');
  await assertFocused(cell('H1'));
  await page.keyboard.press('Control+End');
  await assertFocused(cell('H12'));
  await assertVisibleCell('H12');
  await page.keyboard.press('Tab');
  await assertFocused(page.getByRole('button', { name: 'Add row', exact: true }));
  await page.keyboard.press('Shift+Tab');
  await assertFocused(cell('H12'));

  await status(/^Unsaved changes$/).waitFor();
  await tabTo(page, create);
  const createRequest = url => url.search === '?/save';
  await page.route(createRequest, route => route.continue({
    url: route.request().url() + '&sheet=invalid'
  }), { times: 1 });
  await page.keyboard.press('Enter');
  const denied = page.getByRole('alert').filter({ hasText: 'You do not have access to this sheet.' });
  await denied.waitFor();
  assert.match(await denied.textContent(), /Request ID [a-f0-9-]{36}/);
  assert.equal(await field('B1').inputValue(), '42');
  await assertFocused(create);

  await page.route(createRequest, route => route.abort('failed'), { times: 1 });
  await page.keyboard.press('Enter');
  const failure = page.getByRole('alert').filter({ hasText: 'The save could not be confirmed.' });
  await failure.waitFor();
  assert.match(await failure.textContent(), /Create sheet failed\..*Editor request ID [a-f0-9-]{36}/);
  assert.equal(await field('B1').inputValue(), '42');
  const retry = page.getByRole('button', { name: 'Retry creating sheet', exact: true });
  await assertFocused(retry);
  const allowSave = holdNextSave();
  try {
    await page.keyboard.press('Enter');
    await status(/^Saving…$/).waitFor();
    await assertFocused(create);
  } finally {
    allowSave();
  }
  await status(/^Saved$/).waitFor();
  await assertFocused(save);
  await audit('Saved formula');

  const csv = await downloadWithKeyboard(page, exportGrid, 'sheet.csv');
  await status(/^CSV download started\.$/).waitFor();
  assert.match(csv, /^41,42/);
  const savedCsv = await downloadWithKeyboard(page,
    page.getByRole('link', { name: 'Export saved CSV', exact: true }), 'sheet.csv');
  assert.match(savedCsv, /^41,42/);
  const savedJson = await downloadWithKeyboard(page,
    page.getByRole('link', { name: 'Export saved JSON with formulas', exact: true }), 'sheet.json');
  assert.equal(JSON.parse(savedJson).cells.B1, '=SUM(A1,1)');

  const other = await context.newPage();
  try {
    await other.goto(page.url());
    await other.getByRole('status').filter({ hasText: /^Saved$/ }).waitFor();
    await field('A1').fill('42');
    await save.click();
    await status(/^Saved$/).waitFor();
    await other.getByRole('textbox', { name: 'Cell A1', exact: true }).fill('99');
    await other.getByRole('button', { name: 'Save changes', exact: true }).click();
    const conflict = other.getByRole('alert').filter({ hasText: 'A newer revision exists' });
    await conflict.waitFor();
    assert.match(await conflict.textContent(), /Request ID [a-f0-9-]{36}/);
    assert.equal(await other.getByRole('textbox', { name: 'Cell A1', exact: true }).inputValue(), '99');
  } finally {
    await other.close();
  }

  await open();
  assert.equal(await field('B1').inputValue(), '43');
  const file = page.getByLabel('Import CSV', { exact: true });
  await file.and(page.locator(':enabled')).waitFor();
  await file.setInputFiles({
    name: 'synthetic.csv', mimeType: 'text/csv',
    buffer: Buffer.from(Array.from({ length: 101 }, (_, index) => String(index + 1)).join('\r\n'))
  });
  const replace = page.getByRole('button', { name: 'Replace grid with CSV' });
  await tabTo(page, replace);
  await page.keyboard.press('Enter');
  await status(/^CSV imported\.$/).waitFor();
  await assertFocused(replace);
  await tabTo(page, cell('A1'));
  await page.keyboard.press('Control+End');
  await assertFocused(cell('H101'));
  await page.keyboard.press('Home');
  await assertFocused(cell('A101'));
  await assertVisibleCell('A101');
  assert.equal(await field('A101').inputValue(), '101');
  await page.keyboard.press('ArrowUp');
  await assertFocused(cell('A100'));
  await assertVisibleCell('A100');

  const typed = {
    A1: '176.7', A2: '0.35', A3: 'text', A4: '1,000', A5: '007', B1: '=ROUND(A1*A2,2)',
    B2: '=SUM(492.53,713.58,-757.87)', B3: '=68.18+81.67-149.85', B4: '=IF(A1>A2,"more","less")',
    B5: '=AND(A1,A2)', B6: '=OR(0,A9)', B7: '=ABS(-A1)', B8: '=COUNTA(A1:A9)', B9: '=CONCAT(A3," ",A5)',
    B10: '=A1<=A2', B11: '=A4+1', B12: '=A1/A9', B13: '=MISSING(1)', B14: '=B14', B15: '=A5'
  };
  await page.getByLabel('Visible rows', { exact: true }).selectOption('0');
  for (let row = 1; row <= 15; row++) await field('A' + row).fill(typed['A' + row] ?? '');
  for (let row = 1; row <= 15; row++) await field('B' + row).fill(typed['B' + row]);
  await field('A1').focus();
  for (const [address, result] of crateResults(typed)) {
    assert.equal(await field(address).inputValue(), cellText(result), 'The grid must show the crate\'s result of ' + typed[address]);
  }

  await page.emulateMedia({ colorScheme: 'dark' });
  await audit('Populated sheet in dark mode');
  await page.setViewportSize({ width: 1280, height: 800 });
  await audit('Populated sheet at desktop width');
  await page.setViewportSize({ width: 320, height: 800 });

  await page.getByLabel('Visible rows', { exact: true }).selectOption('0');
  const session = await context.cookies();
  const sent = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/export') sent.push(request.postData());
  });
  const oversized = Array.from({ length: 25 }, (_, row) => Array.from({ length: 21 }, (_, column) =>
    column ? '=CONCAT(A1:A4)' : row < 4 ? 'x'.repeat(4096) : '').join(',')).join('\r\n');
  await file.setInputFiles({ name: 'oversized.csv', mimeType: 'text/csv', buffer: Buffer.from(oversized) });
  await replace.click();
  await status(/^CSV imported\.$/).waitFor();
  assert.equal(await field('U25').inputValue(), 'x'.repeat(16_384));
  for (const [cookies, message] of [
    [[], 'Sign in before importing or exporting CSV.'], [session, 'CSV files can be up to 1 MiB.']
  ]) {
    await context.clearCookies();
    await context.addCookies(cookies);
    await exportGrid.click();
    await page.getByRole('alert').filter({ hasText: message }).filter({ hasText: /Request ID [a-f0-9-]{36}/ }).waitFor();
  }
  assert.deepEqual(sent, ['[]', '[]'], 'A draft too large to export must never be sent');
});
