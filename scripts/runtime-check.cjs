const assert = require('node:assert/strict');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

// Smoke mode blocks outbound Node TCP connections while permitting local services.
const net=require('node:net');
const originalConnect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){
  const options=typeof args[0]==='object'?args[0]:{host:typeof args[1]==='string'?args[1]:undefined};
  if(options.host && !['127.0.0.1','localhost','::1'].includes(options.host))throw Error('Offline smoke blocked external connection');
  return originalConnect.apply(this,args);
};
process.parentPort.on('message',async event=>{
 if(event.data?.type!=='check-persistence')return;
 try{
  const fs=require('node:fs'),{Pool}=require('pg');
  const credentials=JSON.parse(fs.readFileSync(path.join(process.env.POSTGRES_DATA_DIR,'credentials.json'),'utf8'));
  const pool=new Pool({...credentials,host:'127.0.0.1',port:Number(process.env.POSTGRES_PORT||5433),database:process.env.POSTGRES_DB});
  try{
   await pool.query('CREATE TABLE IF NOT EXISTS "_remedSmoke" (id TEXT PRIMARY KEY,value TEXT)');
   const rows=(await pool.query('SELECT value FROM "_remedSmoke" WHERE id=$1',['persistence'])).rows;
   assert.equal(rows.length,process.env.REMED_SMOKE_RESTART==='1'?1:0);
   if(rows.length)assert.equal(rows[0].value,'survives-restart');
   else await pool.query('INSERT INTO "_remedSmoke" VALUES ($1,$2)',['persistence','survives-restart']);
  }finally{await pool.end();}
  process.parentPort.postMessage({type:'database-checked'});
 }catch(error){console.error(error);process.parentPort.postMessage({type:'database-check-failed'});}
});
async function check() {
  const Database = require('libsql/promise');
  const db = new Database(':memory:');
  assert.equal((await (await db.prepare('SELECT 1 AS value')).get()).value, 1);
  db.close();
  const sharp = require('sharp');
  const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: '#ffffff' } }).png().toBuffer();
  assert.equal((await sharp(png).metadata()).width, 1);
  const { Resvg } = require('@resvg/resvg-js');
  assert.ok(new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>').render().asPng().length);
  const quickjs = await import('@jitl/quickjs-singlefile-mjs-release-sync');
  assert.ok(quickjs.default);
  await new Promise((resolve, reject) => {
    // Exercise the separately shipped document worker and its message protocol.
    const coxml = '<remed-ooxml schema="3" session="smoke" file="Test.docx" base-revision="1"><stories><story id="main" kind="body"><p id="p1"><r id="r1">Hello</r></p></story></stories><catalog><styles/><lists templates="bullet decimal"/></catalog></remed-ooxml>';
    const worker = new Worker(path.join(__dirname, 'dist/docx-javascript-worker.cjs'), {
      workerData: { mode: 'permissive', coxml, transaction: { script: 'document.getElementById("r1").textContent = "Updated";', summary: 'Smoke test', response: 'Done' } },
    });
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('Document worker timed out')); }, 15000);
    worker.once('error', error => { clearTimeout(timer); reject(error); });
    worker.once('message', message => {
      clearTimeout(timer);
      void worker.terminate();
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else if (typeof message.value !== 'string' || !message.value.includes('Updated')) reject(new Error('Document edit did not execute'));
      else resolve();
    });
  });
  console.log('PASS native SQLite, Sharp, Resvg, QuickJS module, document worker');
  require('./dist/app.cjs');
}
check().catch(error => { console.error(error); process.exit(1); });
