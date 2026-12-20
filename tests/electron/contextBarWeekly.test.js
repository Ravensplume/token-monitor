'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
function fixture() {
 let render, layouts=0, replacements=0;
 class Element {
   constructor(){this.className='';this.style={};this.children=[];this.nodes=[];this.textContent='';}
   get classList(){
     const contains=c=>this.className.split(' ').includes(c);
     const remove=c=>{this.className=this.className.split(' ').filter(x=>x!==c).join(' ');};
     const add=c=>{if(!contains(c))this.className+=' '+c;};
     return {contains,remove,add,toggle:(c,x)=>x?add(c):remove(c)};
   }
   setAttribute(k,v){this[k]=v;}
   get firstElementChild(){return this.children[0]??null;}
   insertBefore(el,next){this.children.splice(next?this.children.indexOf(next):this.children.length,0,el);el.parent=this;}
   get lastChild(){return this.nodes.at(-1);}
   get lastElementChild(){return this.children.at(-1);}
   get firstChild(){return this.nodes[0]??null;}
   append(...args){for(const v of args){if(v instanceof Element){this.children.push(v);this.nodes.push(v);v.parent=this;}else this.nodes.push({nodeValue:v});}}
   replaceChildren(...args){if(this===main)replacements++;this.children=[];this.nodes=[];this.append(...args);}
   remove(){this.parent.children=this.parent.children.filter(c=>c!==this);}
   querySelector(sel){return this.querySelectorAll(sel)[0]??null;}
   querySelectorAll(sel){
     if(sel==='.readouts > span')return this.querySelector('.readouts')?.children??[];
     return this.children.flatMap(c=>[...(c.classList.contains(sel.slice(1))?[c]:[]),...c.querySelectorAll(sel)]);
   }
   getBoundingClientRect(){return {width:100};}
 }
 const main=new Element();
 const document={documentElement:{},body:{},createElement:()=>new Element(),querySelector:sel=>sel==='main'?main:main.querySelector(sel)};
 let onResize,available=100;
 const window={
   addEventListener(type,fn){if(type==='resize')onResize=fn;},
   getComputedStyle(){
     layouts++;
     const weekly=main.querySelector('.weekly');
     const extra=weekly?.firstElementChild.textContent==='额度'?12:0;
     const saved=main.querySelector('.rate')?.hidden?65:0;
     return {width:(available+extra+saved)+'px'};
   },
   matchMedia:()=>({matches:true}),
   contextBar:{onDisplay:fn=>{render=fn;}}
 };
 const file=require.resolve('../../src/electron/renderer/contextBar/overlay');
 vm.runInNewContext(fs.readFileSync(file,'utf8'),{document,window,HTMLElement:Element,Element});
 const initial={card:false,locked:null,locale:'zh-CN',width:340,status:'estimated',dark:true,counts:[1,2,3,1,4],segments:[1,2,3,1,4,24,65],used:35,capacity:100,tokPerSec:42.8,weeklyRemaining:68,cacheHitRate:.85,meterStatus:'current',showSpeed:true,showCache:true,showUsage:true};
 const show=extra=>render({...initial,...extra});
 show({});
 return {show,main,resize:n=>{available=n;onResize();},strip:main.firstElementChild,track:main.querySelector('.track'),layouts:()=>layouts,replacements:()=>replacements};
}

test('strip and existing track update with weekly remaining only, hover keeps cache hit rate',()=>{
  const f=fixture();
  const weekly=()=>f.main.querySelector('.weekly');
  assert.equal(weekly()?.firstElementChild.textContent,'周额度');
  assert.equal(weekly().lastChild.nodeValue.trim(),'68%');
  for(const [weeklyRemaining, expected] of [[0,'0%'],[null,'—'],[96.5,'96.5%'],[100,'100%']]){
    f.show({weeklyRemaining});
    assert.equal(f.main.firstElementChild,f.strip);
    assert.equal(f.main.querySelector('.track'),f.track);
    assert.equal(weekly().lastChild.nodeValue.trim(),expected);
  }
  f.show({showCache:false});
  assert.equal(weekly(),null);
  f.show({card:true,cacheHitRate:.812,reasons:[],total:11});
  assert.match(f.main.querySelector('.stats').lastElementChild.textContent,/缓存命中率\s+81\.2%/);
  assert.equal(weekly(),null);
});
test('shorten the weekly label before dropping speed, restoring it in place when room returns',()=>{
  const f=fixture();
  for(const [width,label,hideSpeed] of [[60,'周额度',false],[59,'额度',false],[48,'额度',false],[47,'额度',true],[100,'周额度',false]]){
    f.resize(width);
    assert.equal(f.main.querySelector('.weekly').firstElementChild.textContent,label);
    assert.equal(f.main.querySelector('.rate').hidden,hideSpeed);
    assert.equal(f.main.querySelector('.weekly').lastChild.nodeValue.trim(),'68%');
    assert.equal(f.main.querySelector('.track'),f.track);
  }
});
test('the shorter balance labels follow the selected UI language',()=>{
  const f=fixture();
  for(const [locale,expected] of Object.entries({en:'Wk left','zh-CN':'周额度','zh-TW':'週餘',ja:'週残',ko:'주간 잔여',es:'Sem.', 'pt-BR':'Sem.'})){
    f.show({locale});
    assert.equal(f.main.querySelector('.weekly').firstElementChild.textContent,expected,locale);
  }
});
test('the middle checkbox has a localized weekly quota label',()=>{
  const {translate}=require('../../src/electron/renderer/i18n');
  const expected={'zh-CN':'剩余周额度','zh-TW':'剩餘週額度',ja:'週残り',ko:'주간 잔여',en:'Week left',es:'Sem. restante','pt-BR':'Sem. restante'};
  for(const [locale,label] of Object.entries(expected)){
    assert.equal(translate(locale,'settings.tools.contextBarCacheShort'), label);
  }
  assert.equal(translate('zh-CN','settings.tools.contextBarCache'),'剩余周额度');
});
test('normalized Codex usage supplies the requested percentage without swapping in the session or an additional bucket',()=>{
  const source=fs.readFileSync(require.resolve('../../src/electron/main.js'),'utf8');
  const from=source.indexOf('function readContextBarWeeklyRemaining()');
  const to=source.indexOf('function installContextBar()',from);
  const {mapCodexRateLimitsToProvider}=require('../../src/shared/providers/codex/limits');
  const live=mapCodexRateLimitsToProvider({rateLimitsByLimitId:{
    codex: {primary:{usedPercent:9,windowDurationMins:300},secondary:{usedPercent:32,windowDurationMins:10080}},
    extra: {secondary:{usedPercent:88,windowDurationMins:10080}}
  }},{accountKey:'fixture',updatedAt:new Date().toISOString()});
  const context={...require('../../src/electron/renderer/accountIdentity'),
    isProviderStale:require('../../src/shared/limits/core').isProviderStale,
    parseLimitProviders:require('../../src/shared/limits/collector').parseLimitProviders,
    settings:{deviceId:'this-device',limitsEnabled:true,limitProviders:'codex'},
    contextBarLiveKey:'fixture',codexPresentationPendingAccountId:'',latestStatsMatchCurrentSource:()=>true,
    latestStats:{devices:[{deviceId:'this-device',limits:{providers:[live]}}]}};
  assert.equal(vm.runInNewContext(source.slice(from,to)+'\nreadContextBarWeeklyRemaining()',context),68);
});
