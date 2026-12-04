// Fresh loopback backend -> real CLI/HTTP -> subscribed tracker React UI.
// Run after the shared package and agent build: node scripts/test-local-scan-tracker.mjs
// No hosted deployment, existing browser profile, or user media is used.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { build } from 'esbuild';
import { runLocalScanAnalysis, verifyAnonymousConfiguration } from './run-local-scan-analysis.mjs';
import { selectAgentExecution, runTestAgent } from './lib/agent-test-runtime.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const inside = (parent, filename) => { const relative = path.relative(parent, filename); return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)); };
function browserBinary() {
  const cache = process.platform === 'win32' ? path.join(os.homedir(), 'AppData/Local/ms-playwright')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/ms-playwright') : path.join(os.homedir(), '.cache/ms-playwright');
  const suffix = process.platform === 'win32' ? 'chrome-headless-shell-win64/chrome-headless-shell.exe'
    : process.platform === 'darwin' ? 'chrome-headless-shell-mac-arm64/chrome-headless-shell' : 'chrome-headless-shell-linux64/chrome-headless-shell';
  const names = fs.readdirSync(cache).filter(name => /^chromium_headless_shell-\d+$/.test(name)).sort((a,b) => Number(b.split('-').at(-1)) - Number(a.split('-').at(-1)));
  const candidates = names.flatMap(name => [path.join(cache, name, suffix), path.join(cache, name, suffix.replace('arm64', 'x64'))]);
  const selected = candidates.find(filename => { try { return fs.statSync(filename).isFile(); } catch { return false; } });
  assert.ok(selected, 'An already installed headless Chromium is required; this harness does not download a browser');
  return selected;
}

async function runFunctional() {
  const backendUrl = process.env.DRIVEOS_TEST_URL, siteUrl = process.env.DRIVEOS_TEST_SITE_URL;
  const disposable = process.env.DRIVEOS_TEST_ANALYSIS_FIXTURE, testDirectory = process.env.DRIVEOS_TEST_DIRECTORY;
  assert.ok(disposable && testDirectory && path.isAbsolute(disposable) && path.isAbsolute(testDirectory));
  for (const url of [backendUrl, siteUrl]) { const parsed = new URL(url); assert.equal(parsed.protocol, 'http:'); assert.equal(parsed.hostname, '127.0.0.1'); }
  const config = JSON.parse(fs.readFileSync(path.join(disposable, '.convex/local/default/config.json'), 'utf8'));
  verifyAnonymousConfiguration(config, fs.readFileSync(path.join(disposable, '.env.local'), 'utf8'));
  assert.equal(new URL(backendUrl).port, String(config.ports.cloud)); assert.equal(new URL(siteUrl).port, String(config.ports.site));
  const fixture = fs.mkdtempSync(path.join(testDirectory, 'driveos-scan-tracker-'));
  const results = [], secrets = [config.adminKey, config.instanceSecret, 'DriveOS-local-QA-2026!'], hashes = new Map();
  const selection = selectAgentExecution({ entry: process.env.DRIVEOS_TEST_AGENT_ENTRY || path.join(repository, 'apps/agent/dist/index.js'), runtime: process.env.DRIVEOS_TEST_AGENT_RUNTIME || process.execPath });
  const password = 'DriveOS-local-QA-2026!', primaryHome = path.join(fixture, 'agent-home');
  const client = new ConvexHttpClient(backendUrl, { logger: false }), admin = new ConvexHttpClient(backendUrl, { logger: false }); admin.setAdminAuth(config.adminKey);
  const record = name => { results.push({ name, status: 'passed' }); console.log('PASS ' + name); };
  const query = (module, name, args = {}, selectedClient = client) => selectedClient.query(anyApi[module][name], args);
  const mutation = (module, name, args = {}, selectedClient = client) => selectedClient.mutation(anyApi[module][name], args);
  const redact = value => { let text = typeof value === 'string' ? value : JSON.stringify(value, null, 2); for (const secret of secrets) if (typeof secret === 'string' && secret) text = text.split(secret).join('<redacted>'); return text; };
  let tenantId, machine, browserConfig, browser, page, browserProcess, server, browserOutput = '', heldScan;
  const browserErrors = [], requests = [], pageErrors = [], pendingSockets = new Set();
  const browserProfile = path.join(fixture, 'headless-profile');
  function write(root, relative, fill) { const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 17, fill)); const at = new Date(Date.now() - 120_000); fs.utimesSync(file, at, at); hashes.set(file, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')); return file; }
  function assertUntouched() { for (const [file, expected] of hashes) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), expected, 'No tracker action may move/delete/change a fixture file'); }
  function agent(args, label, home = primaryHome) { const result = runTestAgent(selection, args, { cwd: repository, encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, DRIVEOS_AGENT_HOME: home, DRIVEOS_CONVEX_URL: siteUrl } }); fs.writeFileSync(path.join(fixture, label + '.log'), redact((result.stdout || '') + '\n' + (result.stderr || ''))); assert.equal(result.status, 0, label + ' failed: ' + redact(result.stderr || result.error || '')); return result.stdout || ''; }
  async function api(operation, body, token = machine.token) { const response = await fetch(siteUrl + '/api/' + operation, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }); return { status: response.status, body: await response.json() }; }
  async function waitFor(read, predicate, label, timeout = 30_000) { const until = Date.now() + timeout; let last; do { last = await read(); if (predicate(last)) return last; await sleep(100); } while (Date.now() < until); throw new Error('Timed out: ' + label + '; last=' + redact(last)); }
  async function login(email, name) { const auth = await client.action(anyApi.auth.signIn, { provider: 'password', params: { flow: 'signUp', email, password, name, orgName: 'DriveOS Scan Analysis QA' } }); assert.ok(auth.tokens?.token); secrets.push(auth.tokens.token, auth.tokens.refreshToken); client.setAuth(auth.tokens.token); browserConfig = { backendUrl, token: auth.tokens.token }; tenantId = (await query('tenants','currentContext')).tenant.id; return auth; }
  async function analysisComplete() { return waitFor(async () => { const state = await query('scans', 'analysisStatus'); if (state.status === 'queued') { const qa = await admin.query(anyApi.qaScanAnalysisReview.state, { tenantId }); if (qa.scheduled?.state.kind === 'pending' && !qa.state.analysisClaimed && qa.scheduled.scheduledTime > Date.now() + 1500) await admin.mutation(anyApi.qaScanAnalysisReview.expeditePendingRun, { tenantId, analysisRunId: qa.state.analysisRunId }); } assert.notEqual(state.status,'failed',state.error || 'Analysis failed'); return state; }, state => state.status === 'completed' && state.catalogCurrent, 'verified local analysis'); }
  async function noCleanup() { assert.ok((await query('cleanup','listJobs')).every(job => job.action === 'scan')); assert.deepEqual(await query('cleanup','listQuarantine'),[]); assertUntouched(); }
  async function cdp(url) {
    assert.equal(new URL(url).hostname,'127.0.0.1'); const socket = new WebSocket(url), pending = new Map(), handlers = new Map(); pendingSockets.add(socket); let id=0;
    socket.addEventListener('message', event => { const message=JSON.parse(String(event.data)); if(message.id){ const item=pending.get(message.id); if(item){pending.delete(message.id);clearTimeout(item.timeout);message.error?item.reject(new Error(message.error.message)):item.resolve(message.result);}}else for(const fn of handlers.get(message.method)||[])fn(message.params); });
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
    return {close(){socket.close();pendingSockets.delete(socket);},on(name,fn){if(!handlers.has(name))handlers.set(name,[]);handlers.get(name).push(fn);},send(method,params={}){return new Promise((resolve,reject)=>{const n=++id,timeout=setTimeout(()=>{pending.delete(n);reject(new Error('CDP timeout '+method));},15_000);pending.set(n,{resolve,reject,timeout});socket.send(JSON.stringify({id:n,method,params}));});}};
  }
  async function evaluate(expression) { const result=await page.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true}); if(result.exceptionDetails)throw new Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text); return result.result.value; }
  const uiModel = () => evaluate('window.__scanTrackerModel || null');
  async function uiStatus(status) { return waitFor(uiModel, model => model?.status === status, 'subscribed tracker '+status); }
  async function click(label) { await evaluate(`(()=>{const buttons=[...document.querySelectorAll('button')];const button=buttons.find(node=>node.textContent.trim()===${JSON.stringify(label)});if(!button)throw Error('Missing button '+${JSON.stringify(label)}+'; found '+buttons.map(node=>node.textContent.trim()).join(', '));if(button.disabled)throw Error('Disabled button '+${JSON.stringify(label)});button.click();})()`); }
  async function screenshot(label) { const size = await page.send('Page.getLayoutMetrics'); const clip={x:0,y:0,width:Math.ceil(size.cssContentSize.width),height:Math.min(3500,Math.ceil(size.cssContentSize.height)),scale:1}; const shot=await page.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip}); fs.writeFileSync(path.join(fixture,label+'.png'),Buffer.from(shot.data,'base64')); }
  async function navigate() { const previous=await evaluate('window.__scanTrackerLoad || null'); await page.send('Page.navigate',{url:server.fixtureUrl}); await waitFor(()=>evaluate('({ready:window.__scanTrackerReady===true,load:window.__scanTrackerLoad})'),state=>state.ready&&state.load!==previous,'real tracker subscriptions after a fresh page load'); assert.deepEqual(await evaluate('window.__scanTrackerErrors'),[]); }
  async function startBrowser() {
    const nonce=crypto.randomBytes(18).toString('hex'), assets=path.join(fixture,'assets');
    await build({entryPoints:[path.join(repository,'scripts/local-scan-tracker-ui-fixture.tsx')],outdir:assets,bundle:true,platform:'browser',format:'esm',target:'chrome120',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},alias:{'@':path.join(repository,'apps/web/src')},nodePaths:[path.join(repository,'node_modules')],plugins:[{name:'loopback-only-fonts',setup(builder){builder.onLoad({filter:/globals\.css$/},args=>({contents:fs.readFileSync(args.path,'utf8').replace(/^@import[^\r\n]+fonts\.googleapis[^\r\n]+\r?\n/m,''),loader:'css',resolveDir:path.dirname(args.path)}));}}]});
    server=http.createServer((request,response)=>{const url=new URL(request.url,'http://127.0.0.1');requests.push(url.pathname);if(url.pathname==='/'+nonce+'/'){response.setHeader('Content-Type','text/html');response.setHeader('Cache-Control','no-store');response.end('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/'+nonce+'/fixture.css"></head><body><div id="root"></div><script>window.__scanTrackerFixture='+JSON.stringify(browserConfig).replace(/</g,'\\u003c')+';</script><script type="module" src="/'+nonce+'/fixture.js"></script></body></html>');}else if(url.pathname==='/'+nonce+'/fixture.js'||url.pathname==='/'+nonce+'/fixture.css'){const basename=path.basename(url.pathname);response.setHeader('Content-Type',basename.endsWith('.js')?'application/javascript':'text/css');response.end(fs.readFileSync(path.join(assets,'local-scan-tracker-ui-'+basename)));}else{response.statusCode=404;response.end();}});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});server.fixtureUrl='http://127.0.0.1:'+server.address().port+'/'+nonce+'/';
    browserProcess=spawn(browserBinary(),['--user-data-dir='+browserProfile,'--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check','about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    browserProcess.stdout.on('data',data=>browserOutput=(browserOutput+data).slice(-40000));browserProcess.stderr.on('data',data=>browserOutput=(browserOutput+data).slice(-40000));
    const websocket=await waitFor(async()=>{if(browserProcess.exitCode!==null)throw Error('Owned browser exited');return browserOutput.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/)?.[1];},Boolean,'owned headless browser',15_000);
    browser=await cdp(websocket);const targets=await(await fetch('http://127.0.0.1:'+new URL(websocket).port+'/json/list')).json();page=await cdp(targets.find(target=>target.type==='page').webSocketDebuggerUrl);
    page.on('Runtime.exceptionThrown',event=>browserErrors.push(event.exceptionDetails.exception?.description||event.exceptionDetails.text));page.on('Network.requestWillBeSent',event=>{const url=event.request.url;if(!url.startsWith('data:')&&!url.startsWith('about:')&&!['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname))pageErrors.push('Unexpected network origin '+new URL(url).origin);});page.on('Network.webSocketCreated',event=>{if(new URL(event.url).hostname!=='127.0.0.1')pageErrors.push('Unexpected websocket origin');});
    await page.send('Page.enable');await page.send('Runtime.enable');await page.send('Network.enable');await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});await navigate();
  }
  try {
    // Keep the existing real CLI, HTTP, analysis, classification, isolation and
    // destructive-approval regressions in the same owned backend session.
    const baseline=spawnSync(process.execPath,[path.join(repository,'scripts/test-local-scan-analysis.mjs')],{cwd:repository,env:process.env,encoding:'utf8',windowsHide:true,timeout:10*60_000,maxBuffer:12*1024*1024});
    fs.writeFileSync(path.join(fixture,'baseline.log'),redact((baseline.stdout||'')+'\n'+(baseline.stderr||'')));
    assert.equal(baseline.status,0,'Existing scan/analysis/approval harness failed; see baseline.log');
    const marker=(baseline.stdout||'').match(/One-click scan\/analysis evidence: ([^\r\n]+)/);assert.ok(marker);
    const baselineDirectory=fs.realpathSync(marker[1]);assert.ok(inside(testDirectory,baselineDirectory));
    const prior=JSON.parse(fs.readFileSync(path.join(baselineDirectory,'summary.json'),'utf8'));assert.ok(prior.results.length&&prior.results.every(result=>result.status==='passed'));
    results.push(...prior.results);record('existing real scan, analysis, tenant isolation, and explicit cleanup approval regressions pass unchanged');
    await login('qa-scan-tracker-'+Date.now()+'@driveos.test','Scan Tracker QA');
    machine=await mutation('agentAuth','issueMachineToken',{machineName:'Tracker-QA-'+Date.now()});secrets.push(machine.token);
    const roots=[path.join(fixture,'media-a'),path.join(fixture,'media-b')];
    write(roots[0],'06_RENDERS_CACHE/preview-a.dat',65);write(roots[1],'06_RENDERS_CACHE/preview-b.dat',66);write(roots[0],'04_ASSETS/MUSIC/duplicate-a.wav',77);write(roots[1],'04_ASSETS/MUSIC/duplicate-b.wav',77);write(roots[0],'02_RAW/A_CAM/original.mov',71);write(roots[1],'08_DELIVERY/master.mov',72);
    agent(['init','--machine',machine.machineName,'--owner','tracker@driveos.test','--convex',siteUrl,'--auth-token',machine.token,'--roots',roots.join(','),'--full-hash','--central-quarantine','--quarantine',path.join(fixture,'quarantine')],'tracker-init');
    agent(['sync','--once','--full-hash'],'tracker-background-catalog');
    await startBrowser();await waitFor(uiModel,model=>model&&model.status!=='loading'&&!model.current,'no web attempt after background-only cataloging');
    await click('Scan & Analyze');const waiting=await uiStatus('waiting');assert.equal(waiting.current.rows.length,2);assert.equal(waiting.current.expectedDrives,2);assert.ok(waiting.current.batchId);await screenshot('tracker-waiting');
    const requested=await query('cleanup','listJobs');assert.equal(requested.length,2);assert.ok(requested.every(job=>job.scanBatchId===waiting.current.batchId&&job.scanBatchSize===2));
    record('a real browser click queues one two-drive batch and the subscribed tracker shows both waiting requests');
    const queuedEvents=await query('audit','list'),newQueuedEvent=queuedEvents.find(event=>event.action==='job_approve'&&requested.some(job=>job._id===event.entityId));assert.ok(newQueuedEvent);assert.equal(newQueuedEvent.message,'Scan requested. File count is not known when queued.');
    const copyIds=await admin.mutation(anyApi.qaScanAnalysisReview.queuedScanActivityFixtures,{tenantId});await click('Activity & job history');
    for(const [id,message] of [[newQueuedEvent._id,'Scan requested. File count is not known when queued.'],[copyIds[0],'Scan requested. File count is not known when queued.'],[copyIds[1],'Scan completed: 0 files.'],[copyIds[2],'Queued quarantine for 2 file(s).']])await waitFor(()=>evaluate('document.querySelector('+JSON.stringify('[data-activity-id="'+id+'"]')+')?.textContent'),text=>text?.includes(message),'real audit subscription renders honest Activity copy');
    await screenshot('activity-queued-scan-count-desktop');await page.send('Emulation.setDeviceMetricsOverride',{width:320,height:1000,deviceScaleFactor:1,mobile:true});await sleep(200);assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);await screenshot('activity-queued-scan-count-320');await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});await click('Scan tracker');await uiStatus('waiting');await noCleanup();
    record('real audit subscriptions render count-free new and legacy scan requests in Activity at desktop and320px while genuine zero-file completion and quarantine counts remain exact');
    const {createProcessLock}=await import(pathToFileURL(path.join(repository,'apps/agent/dist/scanLock.js')).href);heldScan=createProcessLock(path.join(primaryHome,'driveos-scan.lock'),{honorLegacyOwner:true});assert.equal(await heldScan.acquire(),true);
    assert.match(agent(['run-jobs'],'tracker-busy-scan'),/\[Scan Deferred\]/);assert.deepEqual(await query('cleanup','listJobs'),requested);assert.equal((await uiModel()).status,'waiting');await noCleanup();await heldScan.release();heldScan=null;
    record('a busy real agent leaves the tracked batch waiting without a failed job or physical file changes');
    agent(['run-jobs'],'tracker-real-scan');await analysisComplete();const ready=await uiStatus('ready');assert.equal(ready.current.completedDrives,2);assert.ok(ready.current.rows.every(row=>row.scanCompleted&&row.sessionId&&row.filesScanned>0));assert.ok(ready.verifiedAt>=Math.max(...ready.current.rows.map(row=>row.completedAt)));await screenshot('tracker-success');await noCleanup();
    assert.ok((await query('duplicates','list')).some(cluster=>cluster.type==='exact'));assert.ok((await query('recommendations','list')).some(rec=>rec.type==='delete_cache'));
    record('real agent receipts and verified analysis publish a successful tracker with counts, duplicate groups, and cleanup candidates');
    await click('Cleanup');await waitFor(()=>evaluate('document.body.textContent'),text=>text.includes('Cleanup Recommendations'),'real cleanup screen navigation');assert.equal(await evaluate('window.__scanTrackerNavigation'),'cleanup');await noCleanup();await navigate();
    record('the tracker opens the actual cleanup review screen and navigation never grants file-operation approval');
    const rootsBefore=await query('drives','list'), primaryDrive=rootsBefore.find(drive=>drive.mountPath===roots[0]);
    write(roots[0],'06_RENDERS_CACHE/changed-for-interruption.dat',89);
    const interruptedBatch=await mutation('drives','requestScan',{driveId:primaryDrive._id});agent(['run-jobs'],'tracker-analysis-interruption-scan');
    const analyzing=await uiStatus('analyzing');assert.equal(analyzing.current.batchId,interruptedBatch.scanBatchId);assert.equal((await query('scans','analysisStatus')).status,'queued');await screenshot('tracker-analysis-queued');
    const pendingRun=await admin.query(anyApi.qaScanAnalysisReview.state,{tenantId});
    await assert.rejects(admin.mutation(anyApi.qaScanAnalysisReview.cancelPendingRun,{tenantId,analysisRunId:pendingRun.state.analysisRunId+1}));
    const canceled=await admin.mutation(anyApi.qaScanAnalysisReview.cancelPendingRun,{tenantId,analysisRunId:pendingRun.state.analysisRunId});assert.equal(canceled.canceled,true);
    const stopped=await uiStatus('needs-attention');assert.equal(stopped.analysis.status,'failed');assert.match(stopped.analysis.error,/stopped/i);await screenshot('tracker-analysis-stopped');await noCleanup();
    const unrelatedMetadata=await admin.mutation(anyApi.qaScanAnalysisReview.unrelatedReport,{tenantId,mode:'outdated'});
    await waitFor(uiModel,model=>model?.agentReports.some(row=>row.machineId===unrelatedMetadata.machineId&&row.updateRequired),'unrelated older desktop report');
    await waitFor(()=>evaluate("[...document.querySelectorAll('button')].some(button=>button.textContent.trim()==='Re-run analysis'&&!button.disabled)"),Boolean,'analysis retry beside unrelated older agent');
    record('an unrelated outdated computer report stays visible without suppressing analysis retry');
    await admin.mutation(anyApi.qaScanAnalysisReview.unrelatedReport,{tenantId,mode:'unfinished',...unrelatedMetadata});
    await waitFor(uiModel,model=>model?.agentReports.some(row=>row.machineId===unrelatedMetadata.machineId&&row.status==='unconfirmed'),'unrelated unclosed desktop report');
    const beforeAnalysisRetry=await query('cleanup','listJobs');await click('Re-run analysis');
    await waitFor(()=>evaluate('document.body.textContent'),text=>text.includes('Analysis was run recently. Try again in five minutes.'),'existing manual analysis cooldown feedback');
    await admin.mutation(anyApi.qaScanAnalysisReview.expireFailedCooldown,{tenantId});
    await click('Re-run analysis');
    await waitFor(()=>query('scans','analysisStatus'),state=>['queued','running','completed'].includes(state.status),'browser analysis retry acknowledged');
    await analysisComplete();
    const retriedAnalysis=await uiStatus('ready');assert.equal(retriedAnalysis.current.batchId,interruptedBatch.scanBatchId);
    assert.deepEqual(await query('cleanup','listJobs'),beforeAnalysisRetry);await screenshot('tracker-analysis-only-retry');await noCleanup();
    await admin.mutation(anyApi.qaScanAnalysisReview.unrelatedReport,{tenantId,mode:'remove',...unrelatedMetadata});
    record('analysis-only retry succeeds through the authenticated browser despite an unrelated unclosed receipt, creating no scan or cleanup job');
    const retryBatch=await mutation('drives','requestScan',{driveId:primaryDrive._id});agent(['run-jobs'],'tracker-analysis-worker-recovery');await analysisComplete();const resumed=await uiStatus('ready');assert.equal(resumed.current.batchId,retryBatch.scanBatchId);await noCleanup();
    record('a real pending analysis worker is canceled safely, the browser shows its stopped-worker error, and a clean retry recovers verified results');
    const remote=await mutation('agentAuth','issueMachineToken',{machineName:'Tracker-Other-QA-'+Date.now()});secrets.push(remote.token);const remoteRoot=path.join(fixture,'other-owner-media'),remoteHome=path.join(fixture,'other-agent-home');write(remoteRoot,'06_RENDERS_CACHE/other.dat',83);
    agent(['init','--machine',remote.machineName,'--owner','tracker@driveos.test','--convex',siteUrl,'--auth-token',remote.token,'--roots',remoteRoot,'--full-hash','--central-quarantine','--quarantine',path.join(fixture,'other-quarantine')],'tracker-other-init',remoteHome);agent(['sync','--once'],'tracker-other-catalog',remoteHome);
    const batch=await mutation('drives','requestScan');assert.equal(batch.scanBatchSize,3);agent(['run-jobs'],'tracker-one-owner-finishes');await analysisComplete();const pending=await uiStatus('waiting');assert.equal(pending.current.rows.length,3);assert.equal(pending.current.completedDrives,2);assert.ok(pending.current.rows.some(row=>row.machineId===remote.machineId&&row.status==='waiting'));await screenshot('tracker-other-owner-waiting');
    record('finishing one machine cannot mark a multi-owner attempt successful while another drive is waiting');
    const removed=remoteRoot+'-unplugged';fs.renameSync(remoteRoot,removed);try{agent(['run-jobs'],'tracker-disconnected-drive',remoteHome);}finally{fs.renameSync(removed,remoteRoot);}
    const failed=await waitFor(uiModel,model=>model?.status==='needs-attention'&&model.current?.rows.some(row=>row.machineId===remote.machineId&&row.status==='failed'),'failed request on the disconnected owning drive');await screenshot('tracker-needs-attention');await noCleanup();
    const failedDrive=failed.current.rows.find(row=>row.machineId===remote.machineId&&row.status==='failed');assert.ok(failedDrive.jobId);
    const failedEvent=await waitFor(()=>query('audit','list'),events=>events.some(event=>event.action==='job_failed'&&event.entityId===failedDrive.jobId&&event.failure),'stored failed-job event');
    const failedAudit=failedEvent.find(event=>event.action==='job_failed'&&event.entityId===failedDrive.jobId);assert.equal(failedAudit.failure.source,'snapshot');assert.equal(typeof failedAudit.failure.reason,'string');assert.ok(failedAudit.failure.reason.length>0);assert.equal(failedAudit.failure.machineId,remote.machineId);assert.equal(failedAudit.failure.driveId,failedDrive.driveId);
    const beforeActivity=await query('cleanup','listJobs');await click('Activity & job history');
    const activitySelector='[data-activity-id="'+failedAudit._id+'"]';
    const activityText=await waitFor(()=>evaluate('document.querySelector('+JSON.stringify(activitySelector)+')?.textContent'),text=>text?.includes(failedAudit.failure.reason),'real Activity displays the reported failure reason');
    assert.ok(activityText.includes(failedDrive.machineName));assert.ok(activityText.includes(failedDrive.driveName));assert.match(activityText,/PHT/);assert.match(activityText,/Next step/i);
    await evaluate('document.querySelector('+JSON.stringify(activitySelector+' details summary')+').click()');
    const technical=await evaluate('({open:document.querySelector('+JSON.stringify(activitySelector+' details')+').open,text:document.querySelector('+JSON.stringify(activitySelector+' details')+').textContent})');assert.equal(technical.open,true);assert.ok(technical.text.includes(failedDrive.jobId));assert.ok(technical.text.includes(failedAudit.failure.reason));await screenshot('activity-reported-failure-details');
    assert.deepEqual(await query('cleanup','listJobs'),beforeActivity);await noCleanup();
    record('Activity displays the real disconnected-drive reason, owning computer and drive, next step, PHT time, and technical job details without queueing work');
    await page.send('Emulation.setDeviceMetricsOverride',{width:320,height:1000,deviceScaleFactor:1,mobile:true});await sleep(200);const activityGeometry=await evaluate('({width:innerWidth,scroll:document.documentElement.scrollWidth,errors:window.__scanTrackerErrors})');assert.ok(activityGeometry.scroll<=activityGeometry.width,'Activity failure details fit 320px');assert.deepEqual(activityGeometry.errors,[]);await screenshot('activity-failure-details-320');await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});await click('Scan tracker');await uiStatus('needs-attention');
    record('expanded real Activity failure details remain readable at 320px without browser errors');
    const unrelatedBatch=await mutation('drives','requestScan',{driveId:primaryDrive._id});agent(['run-jobs'],'tracker-unrelated-retry');await analysisComplete();const unrelated=await waitFor(uiModel,model=>model?.current.batchId===unrelatedBatch.scanBatchId,'new unrelated retry receipt');assert.notEqual(unrelated.status,'ready','An unrelated successful retry cannot hide another owner\'s unresolved failure');assert.ok(unrelated.otherAttentionRequests.some(row=>row.machineId===remote.machineId));
    record('an actual disconnected drive is visible, and retrying a different drive cannot hide its failure');
    const remoteDrive=(await query('drives','list')).find(drive=>drive.mountPath===remoteRoot);await mutation('drives','requestScan',{driveId:remoteDrive._id});agent(['run-jobs'],'tracker-matching-recovery',remoteHome);await analysisComplete();const recovered=await uiStatus('ready');assert.ok(recovered.history.length>0);await screenshot('tracker-recovered');await noCleanup();
    const preservedFailure=(await query('audit','list')).find(event=>event._id===failedAudit._id);assert.equal(preservedFailure.failure.reason,failedAudit.failure.reason,'A successful retry never rewrites the earlier failure reason');
    record('only a matching clean retry and current analysis resolve the failed owning drive; earlier attempts stay in history');
    // An unclosed session is not proof of an active file walk, even if its
    // initialized counters remain zero. Its receipt came through real HTTP.
    const abandoned=await api('startScan',{machineId:machine.machineId,driveId:primaryDrive._id,rootPath:roots[0],agentVersion:'1.2.3'});assert.equal(abandoned.status,200);
    await waitFor(uiModel,model=>model?.agentReports.some(report=>report.sessionId===abandoned.body.sessionId),'unconfirmed desktop receipt');
    const beforeGuide=await query('cleanup','listJobs');await click('Check desktop app');const guide=await evaluate("document.querySelector('[aria-label=\"Check desktop scan status\"]').textContent");assert.match(guide,/Scan & Analyze once inside the desktop app/);assert.deepEqual(await query('cleanup','listJobs'),beforeGuide);await noCleanup();
    record('the local desktop guide remains available beside an earlier successful attempt and never queues another scan');
    await evaluate('window.__setScanTrackerNow(Date.now()+20*60*1000)');const aged=await waitFor(uiModel,model=>model?.agentReports.some(report=>report.sessionId===abandoned.body.sessionId&&!report.agentSeenRecently),'aged registration and receipt');assert.equal(aged.agentReports.find(report=>report.sessionId===abandoned.body.sessionId).status,'unconfirmed');await screenshot('tracker-unconfirmed-receipt');await evaluate('window.__setScanTrackerNow(null)');
    record('an unclosed zero-counter HTTP receipt stays completion-unconfirmed as last-seen evidence ages');
    for(const width of [1280,390,320]) {await page.send('Emulation.setDeviceMetricsOverride',{width,height:1000,deviceScaleFactor:1,mobile:width<700});await sleep(200);const geometry=await evaluate('({width:innerWidth,scroll:document.documentElement.scrollWidth,errors:window.__scanTrackerErrors})');assert.ok(geometry.scroll<=geometry.width,'Tracker must fit '+width+'px');assert.deepEqual(geometry.errors,[]);await screenshot('tracker-responsive-'+width);}
    record('the actual subscribed tracker fits desktop, 390px and 320px widths without browser errors');
    const foreign=new ConvexHttpClient(backendUrl,{logger:false});const foreignAuth=await foreign.action(anyApi.auth.signIn,{provider:'password',params:{flow:'signUp',email:'foreign-tracker-'+Date.now()+'@driveos.test',password,name:'Foreign tracker QA',orgName:'Foreign tracker QA'}});secrets.push(foreignAuth.tokens.token);foreign.setAuth(foreignAuth.tokens.token);assert.deepEqual(await query('cleanup','listJobs',{},foreign),[]);assert.deepEqual(await query('scans','list',{},foreign),[]);await assert.rejects(mutation('drives','requestScan',{driveIds:[primaryDrive._id]},foreign));
    record('another authenticated tenant cannot read tracked jobs/sessions or queue a selected drive from this workspace');
    // A separate no-findings workspace proves a successful scan does not
    // depend on there being duplicate or cleanup recommendations.
    await login('empty-tracker-'+Date.now()+'@driveos.test','No Findings Tracker QA');machine=await mutation('agentAuth','issueMachineToken',{machineName:'Tracker-No-Findings-'+Date.now()});secrets.push(machine.token);const emptyRoot=path.join(fixture,'no-findings-media'),emptyHome=path.join(fixture,'no-findings-agent');write(emptyRoot,'02_RAW/A_CAM/unique-original.mov',91);
    agent(['init','--machine',machine.machineName,'--owner','empty@driveos.test','--convex',siteUrl,'--auth-token',machine.token,'--roots',emptyRoot,'--full-hash','--central-quarantine','--quarantine',path.join(fixture,'no-findings-quarantine')],'tracker-empty-init',emptyHome);agent(['sync','--once'],'tracker-empty-catalog',emptyHome);await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});await navigate();await waitFor(uiModel,model=>model&&model.status!=='loading'&&!model.current,'no web attempt in no-findings workspace');await click('Scan & Analyze');await uiStatus('waiting');agent(['run-jobs'],'tracker-empty-real-scan',emptyHome);await analysisComplete();await uiStatus('ready');assert.deepEqual(await query('duplicates','list'),[]);assert.deepEqual(await query('recommendations','list'),[]);await click('Cleanup');const emptyText=await waitFor(()=>evaluate('document.body.textContent'),text=>text.includes('No cleanup recommendations yet'),'empty real cleanup results');assert.ok(emptyText.includes('Cleanup Recommendations'));await screenshot('tracker-no-findings');await noCleanup();
    record('a real protected-only scan reaches verified success with zero findings and an empty cleanup review');
    const ownedEmptyJob=(await query('cleanup','listJobs'))[0],ownedEmptyReceipt=ownedEmptyJob.result.sessionId;
    assert.ok(ownedEmptyReceipt);
    for(let i=0;i<51;i++) {const receipt=await api('startScan',{machineId:machine.machineId,rootPath:path.join(fixture,'metadata-only-receipt-'+i),agentVersion:'qa-metadata-only'});assert.equal(receipt.status,200);assert.equal((await api('completeScan',{sessionId:receipt.body.sessionId,status:'failed',errorsCount:1,filesSeen:0,bytesSeen:0})).status,200);}
    const recentReceipts=await query('scans','list');assert.equal(recentReceipts.length,50);assert.ok(recentReceipts.every(receipt=>receipt._id!==ownedEmptyReceipt));
    const linkedReceipts=await query('scans','receiptsForJobs',{jobIds:[ownedEmptyJob._id]});assert.equal(linkedReceipts.length,1);assert.equal(linkedReceipts[0]._id,ownedEmptyReceipt);assert.equal('rootPath' in linkedReceipts[0],false);assert.deepEqual(await query('scans','receiptsForJobs',{jobIds:[ownedEmptyJob._id]},foreign),[]);await assert.rejects(query('scans','receiptsForJobs',{jobIds:Array(201).fill(ownedEmptyJob._id)}));
    await navigate();await waitFor(()=>evaluate("document.querySelector('[aria-label=\"Scan & Analyze tracker\"] [role=status] h3')?.textContent"),text=>text==='Scan & Analyze succeeded','bounded lookup verifies a receipt older than the recent window');await screenshot('tracker-older-receipt-verified');await noCleanup();
    record('a real linked receipt outside the newest 50 is recovered by the bounded authenticated lookup; another tenant and oversized requests are rejected');
    // Exercise active/expired lease evidence through the real authenticated
    // agent protocol. These metadata-only fixtures do not pretend to walk files.
    const emptyDrive=(await query('drives','list')).find(drive=>drive.mountPath===emptyRoot),leaseBatch=await mutation('drives','requestScan',{driveIds:[emptyDrive._id]});await uiStatus('waiting');const claimToken=crypto.randomUUID();secrets.push(claimToken);
    const claim=await api('updateJobStatus',{jobId:leaseBatch.jobIds[0],status:'running',claimToken,keepCopyProtocol:1});assert.equal(claim.status,200);assert.equal(claim.body.claimed,true);
    const runningReceipt=await api('startScan',{machineId:machine.machineId,driveId:emptyDrive._id,rootPath:emptyRoot,agentVersion:'1.2.5'});assert.equal(runningReceipt.status,200);
    const scanning=await uiStatus('scanning');assert.equal(scanning.current.rows[0].evidence,'lease');assert.equal(scanning.current.rows[0].filesScanned,null);await screenshot('tracker-current-lease');
    await evaluate('window.__setScanTrackerNow('+String(claim.body.leaseExpiresAt+1)+')');const expired=await uiStatus('needs-attention');assert.equal(expired.current.rows[0].status,'unconfirmed');assert.equal(expired.current.rows[0].filesScanned,null);await screenshot('tracker-expired-lease');await evaluate('window.__setScanTrackerNow(null)');
    assert.equal((await api('updateJobStatus',{jobId:leaseBatch.jobIds[0],status:'failed',claimToken,result:{error:'Synthetic QA scan owner stopped before completion.'}})).body.claimed,true);await noCleanup();
    record('real authenticated lease evidence shows scanning, then completion-unconfirmed after its display deadline without inventing a zero-file result');
    const missingReasonBatch=await mutation('drives','requestScan',{driveIds:[emptyDrive._id]}),missingReasonClaim=crypto.randomUUID();secrets.push(missingReasonClaim);assert.equal((await api('updateJobStatus',{jobId:missingReasonBatch.jobIds[0],status:'running',claimToken:missingReasonClaim,keepCopyProtocol:1})).body.claimed,true);assert.equal((await api('updateJobStatus',{jobId:missingReasonBatch.jobIds[0],status:'failed',claimToken:missingReasonClaim,result:{}})).body.claimed,true);
    const missingReasonEvents=await waitFor(()=>query('audit','list'),events=>events.some(event=>event.action==='job_failed'&&event.entityId===missingReasonBatch.jobIds[0]),'failure without a recorded reason');const missingReasonEvent=missingReasonEvents.find(event=>event.action==='job_failed'&&event.entityId===missingReasonBatch.jobIds[0]);assert.equal(missingReasonEvent.failure.reason,null);await click('Activity & job history');await waitFor(()=>evaluate('document.querySelector('+JSON.stringify('[data-activity-id="'+missingReasonEvent._id+'"]')+')?.textContent'),text=>text?.includes('The failure reason is not available in this activity record.'),'honest missing-reason Activity detail');await screenshot('activity-reason-not-available');await noCleanup();
    const beforeMissingDetails=await query('cleanup','listJobs'),missingReasonSelector='[data-activity-id="'+missingReasonEvent._id+'"]';await evaluate('document.querySelector('+JSON.stringify(missingReasonSelector+' details summary')+').click()');await waitFor(()=>evaluate('document.querySelector('+JSON.stringify(missingReasonSelector)+')?.textContent'),text=>text?.includes('No saved failure reason is available for this event.'),'honest on-demand failure lookup');assert.deepEqual(await query('cleanup','listJobs'),beforeMissingDetails);assert.equal(await query('audit','failureDetails',{eventId:missingReasonEvent._id},foreign),null);await noCleanup();
    record('a failed job without an error remains reason-unavailable after a read-only details lookup; another tenant cannot retrieve it');
    const redactionBatch=await mutation('drives','requestScan',{driveIds:[emptyDrive._id]}),redactionClaim=crypto.randomUUID();secrets.push(redactionClaim);
    const rawFailure='Synthetic failure: Bearer qa-private-bearer claim_token=qa-private-claim https://example.invalid/file?signature=qa-private-signature';
    assert.equal((await api('updateJobStatus',{jobId:redactionBatch.jobIds[0],status:'running',claimToken:redactionClaim,keepCopyProtocol:1})).body.claimed,true);
    assert.equal((await api('updateJobStatus',{jobId:redactionBatch.jobIds[0],status:'failed',claimToken:redactionClaim,result:{error:rawFailure}})).body.claimed,true);
    await click('Scan tracker');await waitFor(uiModel,model=>model?.current?.rows.some(row=>row.jobId===redactionBatch.jobIds[0]&&row.status==='failed'),'redacted HTTP-reported failure');
    const renderedFailure=await evaluate('document.body.textContent');assert.match(renderedFailure,/Synthetic failure/);assert.match(renderedFailure,/\[redacted\]/);
    for(const secret of ['qa-private-bearer','qa-private-claim','qa-private-signature'])assert.ok(!renderedFailure.includes(secret),'Tracker must redact '+secret);
    assert.equal((await query('cleanup','listJobs')).find(job=>job._id===redactionBatch.jobIds[0]).result.error,rawFailure);
    await screenshot('tracker-redacted-failure');await noCleanup();
    record('a real authenticated failed-job report retains its recorded evidence while the subscribed tracker redacts credentials and signed URL values');
    // A genuinely empty filesystem scan must keep its confirmed zero count;
    // this is distinct from the unknown count on an unclaimed request.
    await login('zero-file-tracker-'+Date.now()+'@driveos.test','Zero File Tracker QA');machine=await mutation('agentAuth','issueMachineToken',{machineName:'Tracker-Zero-Files-'+Date.now()});secrets.push(machine.token);const zeroRoot=path.join(fixture,'zero-file-media'),zeroHome=path.join(fixture,'zero-file-agent');fs.mkdirSync(zeroRoot);
    agent(['init','--machine',machine.machineName,'--owner','zero@driveos.test','--convex',siteUrl,'--auth-token',machine.token,'--roots',zeroRoot,'--central-quarantine','--quarantine',path.join(fixture,'zero-file-quarantine')],'zero-file-init',zeroHome);agent(['scan-now'],'zero-file-real-scan',zeroHome);await analysisComplete();
    const zeroReceipt=(await query('scans','list')).find(receipt=>receipt.status==='completed');assert.equal(zeroReceipt.filesScanned,0);assert.equal(zeroReceipt.errorsCount,0);const zeroEvent=(await query('audit','list')).find(event=>event.action==='scan_complete'&&event.entityId===zeroReceipt._id);assert.ok(zeroEvent);assert.match(zeroEvent.message,/Scanned 0 files/);
    await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});await navigate();await uiStatus('ready');await click('Activity & job history');const zeroSelector='[data-activity-id="'+zeroEvent._id+'"]';await waitFor(()=>evaluate('document.querySelector('+JSON.stringify(zeroSelector)+')?.textContent'),text=>text?.includes('Scanned 0 files'),'real completed empty-folder scan retains zero in subscribed Activity');await screenshot('activity-confirmed-zero-files-desktop');await page.send('Emulation.setDeviceMetricsOverride',{width:320,height:1000,deviceScaleFactor:1,mobile:true});await sleep(200);assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);await screenshot('activity-confirmed-zero-files-320');await noCleanup();
    record('an actual empty-folder CLI scan succeeds with a verified zero-file receipt and preserves its confirmed count in subscribed desktop/mobile Activity');
    assert.deepEqual(browserErrors,[]);assert.deepEqual(pageErrors,[]);assert.deepEqual(await evaluate('window.__scanTrackerErrors'),[]);
  } catch(error) {process.exitCode=1;results.push({name:'scan tracker end-to-end verification',status:'failed',error:redact(String(error?.stack||error))});console.error('FAIL '+redact(String(error?.stack||error)));}
  finally {
    if(heldScan)await heldScan.release();page?.close();if(browser){try{await browser.send('Browser.close');}catch{}browser.close();}
    if(browserProcess&&browserProcess.exitCode===null){await sleep(1000);if(browserProcess.exitCode===null&&Number.isInteger(browserProcess.pid)) { if(process.platform==='win32')spawnSync('taskkill.exe',['/PID',String(browserProcess.pid),'/T','/F'],{windowsHide:true,stdio:'ignore',timeout:20_000});else browserProcess.kill('SIGTERM'); }}
    for(const socket of pendingSockets)socket.close();if(server)await new Promise(resolve=>server.close(resolve));
    fs.writeFileSync(path.join(fixture,'browser.log'),redact(browserOutput));fs.writeFileSync(path.join(fixture,'summary.json'),redact({fixture,results,browserErrors,pageErrors,loopbackRequests:requests.length,ownedBrowserStopped:!browserProcess||browserProcess.exitCode!==null,fixtureServerStopped:!server||!server.listening})+'\n');
    console.log('One-click scan/analysis evidence: '+fixture);
  }
}

if (process.env.DRIVEOS_TEST_ANALYSIS_FIXTURE) await runFunctional();
else await runLocalScanAnalysis({functionalScript:fileURLToPath(import.meta.url)});
