// Build with bun run build:web. Use a disposable d under $TMPDIR with board/ and harness/chats/.
// HOME="$d" FLEET_HOME="$d" TRACE_PATH="$TMPDIR/ui-trace.json" bun e2e/perf-ui.ts
// Never start the scheduler against the copied board. No live config, accounts or secrets required.
import { chromium } from 'playwright';
import type { LiveStreamState } from '../src/harness/runtime.ts';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { createFleetInstance } from '../src/cli.ts';
import { startFleetHttpServer } from '../src/server/http.ts';

const home = realpathSync(process.env.FLEET_HOME!);
if (!home.startsWith(realpathSync(tmpdir()) + '/')) throw Error('Use a temporary Fleet home');
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false });
const server = startFleetHttpServer(runtime, { host: '127.0.0.1', port: 0 });
// Optional local Playwright server (e.g. Linux headless Chromium in Docker).
// Forward loopback so the fixture server never needs a public listening port.
const browser = process.env.PERF_BROWSER_WS
  ? await chromium.connect(process.env.PERF_BROWSER_WS, {exposeNetwork: '<loopback>'})
  : await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  await page.addInitScript(() => {
    Object.assign(window, { commits: 0, __REACT_DEVTOOLS_GLOBAL_HOOK__: { supportsFiber: true, inject: () => 1, onCommitFiberUnmount() {}, onCommitFiberRoot() { Reflect.set(window, 'commits', Reflect.get(window,'commits') + 1); } } });
  });
  const cdp = await page.context().newCDPSession(page);
  const chunks: unknown[] = [];
  cdp.on('Tracing.dataCollected', e => chunks.push(...e.value));
  await cdp.send('Tracing.start', {categories:'devtools.timeline,blink.user_timing', transferMode:'ReportEvents'});
  let bootstrap = 0;
  page.on('request', r => { if(r.url().endsWith('/api/bootstrap')) bootstrap++; });
  await page.goto(`http://127.0.0.1:${server.port}`);
  await page.locator('button[aria-label="Copy response"]').last().waitFor({state:'attached'});
  const loadMs = await page.evaluate(() => performance.now());
  await page.waitForTimeout(400);
  await page.locator('textarea').last().focus();
  const idleFrameP95 = await page.evaluate(async () => {
    const ts: number[] = []; while(ts.length < 30) ts.push(await new Promise<number>(r => requestAnimationFrame(r)));
    return ts.slice(1).map((v,i) => v-ts[i]!).sort((a,b)=>a-b)[27];
  });
  const startedAt = Date.now();
  const publishDelta = (i: number) => {
    const stream: LiveStreamState = {
      mateId: 'firstmate', busy: true, startedAt, thinkingActive: true,
      partialText: 'Testing '.repeat(i), partialThinking: 'Comparing the frame samples. '.repeat(i + 1),
      activeTools: [
        {id: 'scan', name: 'read', summary: 'Reading fixture trace', input: 'trace.json'},
        {id: 'count', name: 'bash', summary: 'Counting fixture samples', input: 'wc -l samples.txt'},
        {id: 'merge', name: 'bash', summary: '$ fleet merge c-4', input: 'fleet merge c-4'},
      ].map(tool => ({...tool, status: 'running', startedAt, output: ''})),
      turnContent: [
        {type: 'text', text: '## Fixture analysis\n\n- Compare frame times\n- Inspect the live tools'},
        {type: 'tools', callId: 'merge'},
        {type: 'text', text: '```ts\nconst budgetMs = 33;\n```'},
      ],
    };
    runtime.bus.publish('chat.stream', {stream});
  };
  publishDelta(0);
  // Closed drawers omit the live tool rows; exercise the expanded view while typing.
  await page.getByRole('button', {name: /^Reading fixture trace/, expanded: false}).click();
  await page.getByText('Counting fixture samples', {exact: true}).waitFor();
  await page.getByRole('heading', {name: 'Fixture analysis'}).waitFor();
  await page.getByText('$ fleet merge c-4', {exact: true}).waitFor();
  await page.locator('textarea').last().focus();
  const initial = await page.evaluate(() => {
    const frames: number[] = [], input: number[] = [];
    Object.assign(window,{frameSamples: frames,input});
    const tick = (t:number) => { frames.push(t); requestAnimationFrame(tick); }; requestAnimationFrame(tick);
    window.addEventListener('input', e => requestAnimationFrame(() => input.push(performance.now()-e.timeStamp)));
    return Number(Reflect.get(window,'commits'));
  });
  const keys = page.keyboard.type('measuring input latency', {delay: 25});
  for(let i=1;i<=90;i++) {
    publishDelta(i);
    await Bun.sleep(16);
  }
  await keys;
  const stats = await page.evaluate(() => {
    const p95 = (xs:number[]) => xs.sort((a,b)=>a-b)[Math.floor(xs.length*.95)];
    const frames:number[] = Reflect.get(window,'frameSamples');
    return { frameP95:p95(frames.slice(1).map((x,i)=>x-frames[i]!)), inputP95:p95(Reflect.get(window,'input')), frames:frames.length, commits:Number(Reflect.get(window,'commits')), nodes:document.querySelectorAll('*').length };
  });
  const before = bootstrap;
  const card = runtime.cards.list()[0]; if(!card) throw Error('Copy a populated board');
  runtime.bus.publish('card.updated',{cardId:card.id,card});
  await page.waitForTimeout(500);
  const cardCommits = await page.evaluate(()=>Number(Reflect.get(window,'commits'))) - stats.commits;
  const completed = new Promise<void>(r=>cdp.once('Tracing.tracingComplete',()=>r()));
  await cdp.send('Tracing.end'); await completed;
  if(process.env.TRACE_PATH) await Bun.write(process.env.TRACE_PATH,JSON.stringify({traceEvents:chunks}));
  console.log({loadMs,idleFrameP95,...stats,commits:stats.commits-initial, cardCommits, cardBootstraps:bootstrap-before, heapMB:(await cdp.send('Runtime.getHeapUsage')).usedSize/1e6});
  // Unknown/non-board events must refresh bootstrap-only data (e.g. diagnostics).
  const afterCard = bootstrap;
  if (!process.argv.includes('--baseline')) {
    const refresh = page.waitForRequest(r => r.url().endsWith('/api/bootstrap'), {timeout: 5000});
    runtime.bus.publish('wake.error', { error: 'fixture' });
    await refresh;
  }
  if (process.argv.includes('--control')) {
    // Same renderer, viewport and display cadence, but no Fleet code or CSS.
    await page.goto('about:blank');
    await page.setContent('<textarea autofocus></textarea>');
    const blankFrameP95 = await page.evaluate(async () => {
      const ts: number[] = [];
      while (ts.length < 30) ts.push(await new Promise<number>(r => requestAnimationFrame(r)));
      return ts.slice(1).map((t, i) => t - ts[i]!).sort((a, b) => a - b)[27];
    });
    console.log({ blankFrameP95 });
    if (!(blankFrameP95! < 20)) throw Error('Renderer frame control exceeds budget');
  }
  if (!process.argv.includes('--baseline') && (afterCard !== before || !(stats.frameP95! < 33 && stats.inputP95! < 50 && idleFrameP95! < 20))) throw Error('UI budget exceeded');
} finally { await browser.close(); server.stop(true); }
