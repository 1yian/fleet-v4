// bun run build:web && bun e2e/chat-scroll.ts [path-to-firstmate.json]
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

// Start Bun with an isolated HOME too: startup and diagnostics can cache
// the home directory before the fixture runtime is created.
if (process.argv[2] !== '--fixture') {
  const home = mkdtempSync(join(tmpdir(), 'fleet-chat-scroll-'));
  try {
    const child = Bun.spawn([process.execPath, import.meta.filename, '--fixture', ...process.argv.slice(2)], {
      env: {...process.env, HOME: home, FLEET_HOME: home}, stdout: 'inherit', stderr: 'inherit',
    });
    process.exitCode = await child.exited;
  } finally { rmSync(home, {recursive:true, force:true}); }
  process.exit(process.exitCode ?? 0);
}
const home = process.env.FLEET_HOME!;
assert(home.startsWith(join(tmpdir(), 'fleet-chat-scroll-')) && home === process.env.HOME);
const { createFleetInstance } = await import('../src/cli.ts');
const { startFleetHttpServer } = await import('../src/server/http.ts');
const dir = join(home, 'harness/chats');
mkdirSync(dir, { recursive: true });
if (process.argv[3]) copyFileSync(process.argv[3], join(dir, 'firstmate.json'));
else await Bun.write(join(dir, 'firstmate.json'), JSON.stringify(Array.from({length: 80}, (_, i) => ({id: `fixture-${i}`, ts: i, mateId: 'firstmate', role: 'user', text: `Message ${i}\n` + 'Long history. '.repeat(80)}))));
const runtime = await createFleetInstance({fleetHome: home, startScheduler: false});
const server = startFleetHttpServer(runtime, {host: '127.0.0.1', port: 0});
const browser = await chromium.launch({channel: 'chrome'});
try {
  const page = await browser.newPage({viewport: {width: 1100, height: 700}});
  await page.route('**/*', route => new URL(route.request().url()).origin === `http://127.0.0.1:${server.port}` ? route.continue() : route.abort());
  const viewport = page.locator('.fleet-chat .overscroll-y-contain');
  const settle = () => page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  const atBottom = () => viewport.evaluate(el => Math.abs(el.scrollHeight-el.clientHeight-el.scrollTop) <= 1);
  const position = () => viewport.evaluate(el => el.scrollTop);
  const connected = page.waitForResponse(r => r.url().endsWith('/api/events') && r.ok());
  await page.goto(`http://127.0.0.1:${server.port}`); await connected;
  await viewport.waitFor(); await settle();
  assert(await atBottom(), 'initial pin');

  // Also exercise browsers without native scroll anchoring.
  await viewport.evaluate(el => el.style.setProperty('overflow-anchor', 'none'));
  // Delay a snapshot from the old cursor across the prepend commit.
  let resume!: () => void;
  const captured = page.waitForRequest(r => r.url().includes('/api/chats/firstmate?') && r.url().includes('from='));
  const resumed = new Promise<void>(r => { resume = r; });
  await page.route('**/api/chats/firstmate?*from=*', async route => {
    const snapshot = await route.fetch(); await resumed;
    await route.fulfill({response:snapshot});
  }, {times:1});
  runtime.bus.publish('chat.ui_state', {mateId:'firstmate'});
  await captured;
  const earlier = page.waitForResponse(r => r.url().includes('before='));
  const row = await viewport.locator(':scope > div > :first-child').elementHandle();
  const anchorY = await viewport.evaluate(el => { el.scrollTop = 60; return el.firstElementChild!.firstElementChild!.getBoundingClientRect().top; });
  await earlier; await page.waitForFunction(el => !!el.previousElementSibling, row!); await settle();
  assert(Math.abs(await row!.evaluate(el => el.getBoundingClientRect().top) - anchorY) <= 1, 'load-earlier-anchor');
  const reading = await position();
  const retry = page.waitForRequest(r => r.url().includes('/api/chats/firstmate?') && r.url().includes('from='));
  resume(); await retry; await settle();
  assert.equal(await position(), reading, 'stale refresh does not discard prepended rows');
  const card = runtime.cards.create({mate:'firstmate',title:'Scroll fixture',body:'Scroll fixture'});
  runtime.bus.publish('card.updated', {cardId:card.id, card});
  await page.getByText('Scroll fixture', {exact: true}).first().waitFor({state:'attached'}); await settle();
  assert.equal(await position(), reading, 'board-event-no-jump');

  const startedAt = Date.now();
  async function stream(n: number) {
    const marker = `Stream step ${n}`;
    runtime.bus.publish('chat.stream', {stream:{mateId:'firstmate',busy:true,startedAt,partialText:marker+'\n\n'+'Streaming content. '.repeat(n*100),partialThinking:'',activeTools:[]}});
    await page.getByText(marker, {exact:false}).last().waitFor({state:'attached'}); await settle();
  }
  await stream(1);
  assert.equal(await position(), reading, 'scrolled-up-not-yanked');
  // Hold the POST to exercise submit independently of a fast message/stream event.
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  await page.route('**/api/chats/firstmate/messages', async route => {
    await gate;
    const message = {id:'scroll-send',mateId:'firstmate',role:'user' as const,text:'Scroll test send',ts:Date.now()};
    runtime.getChatHistory('firstmate').push(message);
    runtime.bus.publish('chat.message', {message});
    await route.fulfill({json:{message}});
  });
  const input = page.locator('.fleet-composer textarea');
  await input.fill('Scroll test send'); await input.press('Enter'); await settle();
  const refreshed = page.waitForResponse(r => r.url().includes('/api/chats/firstmate?') && r.url().includes('from='));
  const pinnedOnSend = await atBottom(); release();
  assert(pinnedOnSend, 'send-pins-bottom');
  await refreshed;
  const sent = page.getByText('Scroll test send',{exact:true});
  await sent.waitFor(); await settle();
  assert(await atBottom(), 'message stays pinned');
  const bubble = await sent.boundingBox(), bounds = await viewport.boundingBox();
  assert(bubble && bounds && bubble.y >= bounds.y && bubble.y + bubble.height <= bounds.y + bounds.height, 'sent message visible');
  await stream(2); await stream(3); assert(await atBottom(), 'stream-pinned');
  await viewport.evaluate(el => { el.scrollTop -= 40; }); await settle();
  const nearBottom = await position(); await stream(4);
  assert.equal(await position(), nearBottom, 'small upward scroll opts out');
  assert.equal(await page.getByRole('button',{name:'Jump to latest'}).getAttribute('data-visible'), 'true');
  const homeButton = page.getByRole('navigation', {name:'Main navigation'}).getByRole('button', {name:/^Home\b/});
  const openCard = () => page.getByRole('button', {name:/Scroll fixture/}).click();
  const reply = page.getByPlaceholder(`Reply on ${card.id} (wakes ${card.holder})...`);
  const stored = (key: string) => page.evaluate(key => [sessionStorage.getItem(key), localStorage.getItem(key)], `fleet-composer-draft:${key}`);
  const chatKey = 'chat:firstmate';
  await openCard(); await homeButton.click();
  assert.equal(await input.inputValue(), '', 'sent chat stays empty after navigation');
  await page.reload();
  assert.equal(await input.inputValue(), '', 'sent chat stays empty after reload');

  // A mate turn may fail after the POST has already saved the user message.
  await page.unroute('**/api/chats/firstmate/messages');
  await page.route('**/api/chats/firstmate/messages', async route => {
    const {text} = route.request().postDataJSON();
    const message = {id:'saved-before-error',mateId:'firstmate',role:'user' as const,text,ts:Date.now()};
    runtime.getChatHistory('firstmate').push(message);
    await route.fulfill({status:500,json:{error:'Mate turn failed'}});
  });
  await input.fill('Saved before error');
  await page.waitForFunction(key => localStorage.getItem(key) === 'Saved before error', `fleet-composer-draft:${chatKey}`);
  await input.press('Enter');
  await page.getByText('Saved before error', {exact:true}).waitFor();
  await page.getByText('Chat request failed.', {exact:false}).waitFor();
  assert.equal(await input.inputValue(), '', 'a saved chat message is not restored on POST error');
  assert.deepEqual(await stored(chatKey), [null, null]);
  await openCard(); await homeButton.click();
  assert.equal(await input.inputValue(), '', 'chat stays empty after navigation');
  await page.reload();
  assert.equal(await input.inputValue(), '', 'chat stays empty after reload');

  await input.fill('Unsent chat draft');
  await openCard(); await homeButton.click();
  assert.equal(await input.inputValue(), 'Unsent chat draft');
  await page.reload();
  assert.equal(await input.inputValue(), 'Unsent chat draft');
  await input.fill(''); await page.reload();
  assert.equal(await input.inputValue(), '', 'manually emptying the chat removes the draft');

  // Stall the reply POST: dispatch must clear the pending and persisted draft
  // without waiting for the server response.
  await openCard();
  await reply.fill('Unsent card draft');
  await homeButton.click(); await openCard();
  assert.equal(await reply.inputValue(), 'Unsent card draft');
  await page.reload(); await openCard();
  assert.equal(await reply.inputValue(), 'Unsent card draft');
  let releaseReply!: () => void;
  const replyGate = new Promise<void>(r => { releaseReply = r; });
  const replyUrl = `**/api/cards/${card.id}/reply`;
  await page.route(replyUrl, async route => { await replyGate; await route.continue(); });
  const replyRequest = page.waitForRequest(replyUrl);
  const replyResponse = page.waitForResponse(replyUrl);
  await reply.fill('Sent card reply'); await reply.press('Enter'); await replyRequest;
  assert.equal(await reply.inputValue(), '', 'card reply clears at dispatch');
  assert.deepEqual(await stored(`card:${card.id}`), [null, null]);
  await homeButton.click(); await openCard();
  assert.equal(await reply.inputValue(), '', 'card reply stays empty after navigation');
  releaseReply();
  assert((await replyResponse).ok());
  await page.reload(); await openCard();
  assert.equal(await reply.inputValue(), '', 'card reply stays empty after reload');
  console.log('Chat scroll and composer draft browser checks passed');
} finally { await browser.close(); server.stop(true); }
