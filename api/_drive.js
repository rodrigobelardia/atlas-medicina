// Armazenamento no Google Drive do dono, com a mesma interface que o site já usava.
// Um Apps Script guarda o índice e trava as gravações. A leitura dos arquivos grandes vai direto ao Drive.
export class BlobPreconditionFailedError extends Error{}
const url=()=>process.env.ATLAS_DRIVE_URL,key=()=>process.env.ATLAS_DRIVE_KEY
const LIMIT=25000
let bearer='',until=0
const ids=new Map(),memo=new Map()
async function script(op,body={}){
 if(!url()||!key())throw Error('armazenamento')
 const r=await fetch(url(),{method:'POST',body:JSON.stringify({key:key(),op,...body}),redirect:'follow',signal:AbortSignal.timeout(LIMIT)})
 const text=await r.text()
 let out
 try{out=JSON.parse(text)}catch{throw Error('resposta do Drive')}
 if(out.token){bearer=out.token;until=Date.now()+20*60000}
 if(out.erro)throw Error('Drive: '+out.erro)
 return out
}
// Nome com hash do conteúdo ou da fonte: nunca muda, então o endereço pode ficar na memória
const fixed=p=>/^(?:leitura\/arquivos\/|leitura\/\d{4}-\d\d-\d\d-|provas\/(?:banco-|fig\/|pdf\/))/.test(p)
async function open(path,again){
 let id=ids.get(path)
 if(!id||Date.now()>until){
  const f=await script('acha',{path})
  if(!f.id)return null
  id=f.id;ids.set(path,id)
 }
 const r=await fetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'?alt=media',{headers:{authorization:'Bearer '+bearer},signal:AbortSignal.timeout(60000)})
 if(r.ok)return r
 await r.body?.cancel()
 if(!again&&[401,403,404].includes(r.status)){until=0;ids.delete(path);return open(path,true)}
 throw Error('Drive '+r.status)
}
export async function get(path,{useCache=true}={}){
 if(fixed(path)){
  const r=await open(path)
  return r&&{stream:r.body,blob:{etag:path}}
 }
 const old=memo.get(path)
 // Guarda o pedido, não só a resposta: duas leituras ao mesmo tempo viram uma
 let wait=useCache&&old&&Date.now()-old.at<60000?old.wait:null
 if(!wait){
  wait=script('le',{path}).then(f=>{if(f.id&&f.text===undefined)throw Error('arquivo grande');return f})
  if(useCache){const mine={at:Date.now(),wait};memo.set(path,mine);const drop=()=>{if(memo.get(path)===mine)memo.delete(path)};wait.then(f=>{if(!f.id)drop()},drop)}
 }
 const f=await wait
 return f.id?{stream:new Response(f.text).body,blob:{etag:f.etag}}:null
}
export async function put(path,data,{ifMatch,allowOverwrite=false}={}){
 const f=await script('grava',{path,text:String(data),ifMatch:ifMatch||null,overwrite:!!allowOverwrite})
 memo.delete(path)
 if(f.conflito)throw new BlobPreconditionFailedError()
 if(!f.etag)throw Error('gravação')
 return {etag:f.etag}
}
