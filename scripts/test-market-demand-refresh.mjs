// Run the actual owner loader, the Market Demand map panel and the mutation
// refresh helper with no network and no map library (owner, 2026-11-30: the
// screen is now a map beside an area panel, owner/assets/market-demand-map.js).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const dashboard = await readFile(new URL('../owner/index.html', import.meta.url), 'utf8');
const mapModule = await readFile(new URL('../owner/assets/market-demand-map.js', import.meta.url), 'utf8');
function fn(name) {
  const match = new RegExp(`  (?:async )?function ${name}\\(`).exec(dashboard);
  assert.ok(match, `${name} exists`);
  const end = dashboard.indexOf('\n  }', match.index) + '\n  }'.length;
  return dashboard.slice(match.index, end);
}
const lifecycle = dashboard.slice(dashboard.indexOf('  var _marketDemandTimer ='), dashboard.indexOf('  function mdSetLoading()'));
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const profile = { id:'00000000-0000-4000-8000-000000000001', recordType:'easer', name:'Fixture Easer', status:'active',
  applicationStatus:'approved', city:'Round Rock', state:'TX', zip:'78664', lat:30.5148, lng:-97.6681, radiusMiles:50, marketLabel:'Austin / Central Texas',
  isAvailable:false, eligible:true, missingItems:[], locationIssue:null };
const blocked = { ...profile, id:'00000000-0000-4000-8000-000000000002', name:'Fixture Held Easer', eligible:false,
  city:'Different recorded city', missingItems:['Current contractor agreement'], locationIssue:'Recorded city differs from ZIP area' };
const waitlist = { id:'waitlist-fixture', recordType:'waitlist', name:'Fixture Waiting Applicant', status:'pending', city:'Austin', zip:'',
  lat:null, lng:null, marketLabel:'Location review', locationIssue:'ZIP is missing' };
function market(index) {
  const rows = index === 0 ? [profile,blocked] : [];
  return { marketKey:'fixture-'+index, marketLabel:index === 0 ? 'Austin / Central Texas' : 'Fixture area '+index,
    isActiveMarket:true, coverageKnown:true, activationStatus:index === 0 ? 'LIMITED COVERAGE' : 'COVERAGE NEEDED',
    requestCount:0, bookedCount:0, unbookedCount:0, manualDispatchCount:0, totalEasers:rows.length,
    approvedEasers:rows.length, readyEasers:index === 0 ? 1 : 0, waitlistEasers:0, topServices:[], requestedZips:[], point:index === 0 ? { lat:30.5, lng:-97.7 } : null,
    demandRows:[], bookedRows:[], unbookedRows:[], supplyRows:{all:rows,approved:rows,ready:index === 0 ? [profile] : [],online:[],pending:[],waitlist:[],reviewRecords:index === 0 ? [blocked] : []} };
}
function snapshot(overrides = {}) {
  const markets = Array.from({length:15}, (_, i) => market(i));
  return { generatedAt:'2026-09-23T15:00:00Z', supplyAvailable:true, waitlistAvailable:true,
    sourceStatus:{easers:'available',waitlist:'available',bookings:'available',requests:'available'},
    summary:{readyEasers:1,easerSupplyByMarket:2,ownerActionRequired:2}, markets, requests:[],
    summaryRows:{demand:[],bookings:[],manualAssignment:[],ready:[profile],approved:[profile,blocked],allEasers:[profile,blocked],pending:[],reviewRecords:[blocked,waitlist],waitlist:[waitlist]}, ...overrides };
}

function harness() {
  const elements = new Map(), requests = [], intervals = new Map(), listeners = {}, calls = [];
  // Ids the dashboard only has once the map or an area renders them.
  const absent = new Set(['md-map','md-map-fallback','dh-status','dh-body']);
  let nextInterval = 0;
  function element() {
    const attrs = {};
    return {innerHTML:'',textContent:'',style:{},scrollTop:0,checked:true,
      classList:{remove() {},add() {},toggle() {}}, querySelector() { return null; },
      addEventListener() {}, getAttribute(name) { return attrs[name] ?? null; }, setAttribute(name, value) { attrs[name] = String(value); },
    };
  }
  function get(id) { if (absent.has(id)) return null; if (!elements.has(id)) elements.set(id, element()); return elements.get(id); }
  const document = {hidden:false,getElementById:get,querySelectorAll:()=>[],
    addEventListener:(name,callback)=>{listeners['document:'+name]=callback;} };
  const window = {addEventListener:(name,callback)=>{listeners['window:'+name]=callback;}};
  const context = vm.createContext({document,window,console,esc,headers:()=>({}),currentView:'market-demand',ownerSessionToken:'fixture-only',
    fetch:(url,options)=>new Promise((resolve,reject)=>requests.push({url,options,resolve,reject})),
    setInterval:(callback,ms)=>{const id=++nextInterval; intervals.set(id,{callback,ms}); return id;},clearInterval:id=>intervals.delete(id),
    loadAssemblerList:async()=>{calls.push('roster'); return true;},loadAssemblers:async()=>{calls.push('assignment');},
    allAssemblerProfiles:[],toast:message=>calls.push(message),currentAssemblerDetailId:null,
  });
  vm.runInContext(mapModule, context);
  vm.runInContext([lifecycle,fn('mdSetLoading'),fn('renderMarketDemand'),fn('reloadAssemblersAndMaybeRefreshDetail')].join('\n'),context);
  function respond(index,data,ok=true) { requests[index].resolve({ok,json:async()=>data}); }
  const panel = () => get('md-panel-body').innerHTML;
  const md = () => context.window.OwnerMarketDemand;
  return {context,elements,requests,intervals,listeners,calls,get,respond,panel,md};
}
const flush = () => new Promise(resolve=>setImmediate(resolve));

// Latest-request wins, including a slower previous request's failure.
const race=harness();
const old=race.context.loadMarketDemand(), fresh=race.context.loadMarketDemand();
race.respond(1,snapshot({markets:[{...market(0),marketLabel:'New snapshot area'}]})); await fresh;
race.respond(0,snapshot({markets:[{...market(0),marketLabel:'Old snapshot area'}]})); await old;
assert.match(race.panel(),/New snapshot area/);
assert.doesNotMatch(race.panel(),/Old snapshot area/);
assert.equal(race.requests[0].options.cache,'no-store');
const losing=race.context.loadMarketDemand(), winning=race.context.loadMarketDemand();
race.respond(3,snapshot()); await winning;
race.requests[2].reject(new Error('Older request failed')); await losing;
assert.match(race.get('md-snapshot-status').textContent,/snapshot loaded/);
assert.equal(race.get('nav-market-demand').textContent,2);

// Every area is reachable: active areas listed, quiet ones named in one line.
assert.match(race.panel(),/Austin \/ Central Texas/);
assert.match(race.panel(),/Fixture area 14/,'The 13th-15th areas must not disappear');
assert.match(race.panel(),/14 areas with no requests or ready Easers yet/);
// Figures are list lengths and open their lists.
assert.match(race.panel(),/data-md-list="ready"><span class="md-figure-value">1</);
assert.match(race.panel(),/Locations to check: 2/);
assert.doesNotMatch(race.panel(),/All Easers|Applications:|Waitlist:/,'Market Demand shows ready supply only (owner, 2026-12-03)');
// An area: its ready Easers with location, availability and travel distance;
// a held or rejected account is not listed here.
race.md().select('fixture-0');
assert.match(race.panel(),/Recorded location: Round Rock, TX, 78664/);
assert.doesNotMatch(race.panel(),/Fixture Held Easer|Needs: Current contractor agreement/);
assert.match(race.panel(),/Availability off/);
assert.match(race.panel(),/Travels up to 50 mi/);
assert.match(race.panel(),/<dt>Ready Easers<\/dt><dd>1<\/dd>/);
assert.match(race.panel(),/Ready Easers \(1\)/);
assert.match(race.panel(),/data-demand-easer="00000000-0000-4000-8000-000000000001"/);
// The open area survives a poll.
const keepArea=race.context.loadMarketDemand(); race.respond(4,snapshot()); await keepArea;
assert.match(race.panel(),/Recorded location: Round Rock, TX, 78664/,'a refresh keeps the open area');
race.md().back();
// Total lists: Locations to check lists waitlist entries, but they are not Easer links.
race.md().openList('reviewRecords');
assert.match(race.panel(),/Fixture Waiting Applicant/);
assert.doesNotMatch(race.panel(),/data-demand-easer="waitlist-fixture"/);
assert.match(race.panel(),/Locations to check \(2\)/);
race.md().back();
// Names are escaped.
race.md().render(snapshot({summaryRows:{...snapshot().summaryRows,ready:[{...profile,name:'<script>bad</script>',missingItems:['<img src=x>']}]}}));
race.md().openList('ready');
assert.doesNotMatch(race.panel(),/<script>|<img src=x>/);
race.md().back();
race.md().render(snapshot());

// Refresh keeps the entire previous snapshot when it fails.
const beforeHtml=race.panel();
const failed=race.context.loadMarketDemand();
assert.equal(race.panel(),beforeHtml,'loading does not blank a snapshot on screen');
race.requests[5].reject(new Error('Offline')); await failed;
assert.equal(race.panel(),beforeHtml);
assert.match(race.get('md-snapshot-status').textContent,/previous snapshot; current counts are unverified/);
assert.match(race.get('md-snapshot-status').textContent,/Sep|9\/23\/2026/);
assert.equal(race.get('nav-market-demand').textContent,'!');
// A first load that fails says the counts are unknown.
const initialFailure=harness();
const unavailable=initialFailure.context.loadMarketDemand();
assert.match(initialFailure.panel(),/Loading market data/);
initialFailure.requests[0].reject(new Error('Unavailable')); await unavailable;
assert.match(initialFailure.panel(),/not a count of zero/);

// Independent failure truth: an unreadable source is Unknown, never zero.
const partial=harness();
partial.md().render(snapshot({supplyAvailable:false,markets:[{...market(0),activationStatus:'SUPPLY UNAVAILABLE'}]}));
assert.match(partial.panel(),/<span class="md-figure-value">Unknown<\/span><span class="md-figure-label">Ready Easers/);
assert.match(partial.panel(),/Easers unknown/);
assert.match(partial.panel(),/Locations to check: Unknown/);
assert.doesNotMatch(partial.panel(),/data-md-list="ready"/,'an unknown figure does not open a list');
partial.md().select('fixture-0');
assert.match(partial.panel(),/Easer records could not be read\. This is not a count of zero\./);
partial.md().back();
partial.md().render(snapshot({waitlistAvailable:false,markets:[market(0)]}));
assert.match(partial.panel(),/data-md-list="ready"><span class="md-figure-value">1</);
assert.match(partial.panel(),/Locations to check: Unknown/);
partial.md().render(snapshot({sourceStatus:{requests:'unavailable'},markets:[market(0)]}));
assert.match(partial.panel(),/<span class="md-figure-value">Unknown<\/span><span class="md-figure-label">Requests/);
assert.match(partial.panel(),/<span class="md-figure-value">0<\/span><span class="md-figure-label">Bookings/);

// Poll only while visible/authenticated, refresh on focus/visibility, stop the timer on leaving.
const polling=harness();
polling.context.startMarketDemand();
assert.equal(polling.requests.length,1);
const timer=[...polling.intervals.values()][0]; assert.equal(timer.ms,30000);
polling.context.document.hidden=true; timer.callback(); assert.equal(polling.requests.length,1);
polling.context.document.hidden=false; polling.listeners['document:visibilitychange'](); assert.equal(polling.requests.length,2);
polling.listeners['window:focus'](); assert.equal(polling.requests.length,3);
timer.callback(); assert.equal(polling.requests.length,4);
polling.context.currentView='assemblers'; timer.callback(); polling.listeners['window:focus'](); assert.equal(polling.requests.length,4);
polling.context.currentView='market-demand'; polling.context.ownerSessionToken=''; timer.callback(); assert.equal(polling.requests.length,4);
polling.context.stopMarketDemand(); assert.equal(polling.intervals.size,0);

// Actual post-mutation reload helper invalidates older reads and fetches the visible market.
const changed=harness();
const beforeChange=changed.context.loadMarketDemand();
const reloaded=changed.context.reloadAssemblersAndMaybeRefreshDetail(profile.id,false);
assert.deepEqual(changed.calls,['roster','assignment']); assert.equal(changed.requests.length,2);
changed.respond(1,snapshot({markets:[{...market(0),marketLabel:'After Easer change'}]})); await reloaded;
changed.respond(0,snapshot({markets:[{...market(0),marketLabel:'Before Easer change'}]})); await beforeChange;
assert.match(changed.panel(),/After Easer change/);
changed.context.currentView='assemblers';
await changed.context.reloadAssemblersAndMaybeRefreshDetail(profile.id,false);
assert.equal(changed.requests.length,2,'Hidden market waits for next visit rather than fetching in the background');
assert.match(changed.get('md-snapshot-status').textContent,/needs refreshing/);

// Actual modal action reaches the same refresh only after successful server mutation.
const action=harness(); action.context.window.confirm=()=>true;
const actionStart=dashboard.indexOf('  window.asmAction = async function(');
vm.runInContext(dashboard.slice(actionStart,dashboard.indexOf('\n  };',actionStart)+6),action.context);
const rejected=action.context.window.asmAction(profile.id,'mark_id_verified');
action.respond(0,{error:'Not permitted'},false); await rejected;
assert.equal(action.calls.includes('roster'),false); assert.equal(action.requests.length,1);
const successful=action.context.window.asmAction(profile.id,'mark_id_verified');
action.respond(1,{ok:true}); await flush();
assert.deepEqual(action.calls.slice(-2),['roster','assignment']);
assert.equal(action.requests[2].url,'/api/owner/market-demand');
action.respond(2,snapshot()); await successful;

for (const script of dashboard.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) if (script[1].trim()) new vm.Script(script[1]);
new vm.Script(mapModule);
console.log('Market demand frontend: PASS (latest response, open area kept across polls, mutation refresh, visible polling, failure snapshots, source availability, every area, detailed records)');
