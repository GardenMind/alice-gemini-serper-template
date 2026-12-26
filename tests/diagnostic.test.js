import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/index.js';
const sse=(...texts)=>new Response(texts.map(text=>'data: '+JSON.stringify({candidates:[{content:{parts:[{text}]}}]})+'\r\n\r\n').join(''));
process.env.GEMINI_API_KEY=' sensitive-marker\n';
process.env.VERCEL_REGION='sensitive-marker';
for(const [reason,message,category] of [
 ['API_KEY_INVALID','API key expired. sensitive-marker','KEY_EXPIRED'],
 ['API_KEY_INVALID','sensitive-marker','API_KEY_INVALID'],
 ['sensitive-marker','User location is not supported','LOCATION'],
 ['sensitive-marker','sensitive-marker','UNKNOWN'],
 ['throw','','fallback'],['ok','','answer received']
]) test(category,async t=>{
 let logs=[];
 for(const fn of ['warn','error','info']) t.mock.method(console,fn,(...a)=>logs.push(a.join(' ')));
 let auth;
 t.mock.method(global,'fetch',async(url,options)=>{
   auth=options.headers['x-goog-api-key'];
   if(reason==='throw') throw Error('sensitive-marker');
   if(reason==='ok') return sse('От','вет');
   return Response.json({error:{status:'sensitive-marker',message,details:[{reason}]}},{status:400});
 });
 const result=await handler({method:'POST',body:{request:{command:'sensitive-marker'}}},{status(n){assert.equal(n,200);return this},json(x){return x}});
 assert.equal(auth,'sensitive-marker');
 if(category.startsWith('KEY_')||category==='API_KEY_INVALID') assert.match(result.response.text,/API-ключ/);
 assert.ok(logs.join(' ').includes(category));
 assert.ok(!logs.join(' ').includes('sensitive-marker'));
 assert.equal(result.response.text==='Ответ',reason==='ok');
});
const call=(command,weather=false)=>handler({method:'POST',body:{request:{command},state:{session:{weather}}}},{status(n){assert.equal(n,200);return this},json(x){return x}});
test('weather local midnight, fallback and media intent',async t=>{
 const now=Date.parse('2026-12-31T22:04:00Z');
 t.mock.method(Date,'now',()=>now);
 const data={utc_offset_seconds:7200,current_units:{temperature_2m:'°C'},current:{time:'2027-01-01T00:00',temperature_2m:-3,weather_code:71},daily_units:{temperature_2m_min:'°C',temperature_2m_max:'°C'},daily:{time:['2027-01-01','2027-01-02'],temperature_2m_min:[-5,0],temperature_2m_max:[1,12],weather_code:[3,61]}};
 let calls=0;
 t.mock.method(global,'fetch',async url=>{
   calls++;
   if(url.includes('googleapis')) return sse('Gemini');
   assert.ok(url.includes('open-meteo.com'));
   return Response.json(data);
 });
 for(const cmd of ['включи музыку','Включи, пожалуйста, подкаст','поставь любимую музыку','запусти последний выпуск подкаста']) {
   const r=await call(cmd);assert.equal(r.response.end_session,true);assert.equal(r.response.tts,'sil <[100]>');
 }
 assert.equal(calls,0);
 for(const cmd of ['Как включить музыку?','Что такое подкаст','Расскажи про музыку','Не включай музыку','включи в ответ вопрос про музыку','почему идет дождь']) assert.equal((await call(cmd)).response.text,'Gemini');
 for(const [cmd,re] of [['Какая сейчас погода в Зеленоградске?',/минус 3 градуса, снег/],['погода на сегодня',/максимум 1 градус/],['А завтра?',/12 градусов/],['прогноз погоды на завтра',/дождь/],['будет ли завтра дождь',/Завтра/]]) {
   const r=await call(cmd,true);assert.match(r.response.tts,re);assert.equal(r.session_state.weather,true);
 }
 for(const cmd of ['погода в Казани','погода на неделю','погода в Зеленоградске послезавтра']) assert.match((await call(cmd)).response.text,/Могу назвать/);
 data.current.temperature_2m=null;
 assert.match((await call('погода')).response.text,/Не удалось/);
 data.daily.time=[];
 assert.match((await call('погода завтра')).response.text,/Не удалось/);
});

for(const [name,first,re] of [['partial','Готовое предложение. Обрыв',/^Готовое предложение\.$/],['nothing',null,/Не успел додумать/]]) test('deadline '+name,async t=>{
 t.mock.method(global,'fetch',async(url,{signal})=>{
   const body=new ReadableStream({start(c){
     if(first) c.enqueue(new TextEncoder().encode('data: '+JSON.stringify({candidates:[{content:{parts:[{text:first}]}}]})+'\n\n'));
     signal.addEventListener('abort',()=>c.error(signal.reason));
   }});
   return new Response(body);
 });
 const start=Date.now(), r=await call('расскажи про марс');
 assert.match(r.response.text,re);
 assert.ok(Date.now()-start<4100);
});
test('no response headers before deadline',async t=>{
 t.mock.method(global,'fetch',(url,{signal})=>new Promise((_,no)=>signal.addEventListener('abort',()=>no(signal.reason))));
 assert.match((await call('расскажи про марс')).response.text,/Не успел додумать/);
});
