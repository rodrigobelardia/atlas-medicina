import {get,put,BlobPreconditionFailedError} from './_drive.js'
import {writeCards,answerQuestion,BrainBusy} from './_brain.js'
import {gunzipSync} from 'node:zlib'
import {createHash,randomBytes,scrypt,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'

const origin='https://atlas-medicina-umber.vercel.app'
const lifetime=21*86400
const cookie='__Host-atlas'
const account='conta/perfil.json'
const hash=v=>createHash('sha256').update(v).digest('hex')
const passwordKey=(v,salt)=>promisify(scrypt)(v,salt,64,{N:131072,r:8,p:1,maxmem:200*1024*1024})
const read=async(path,useCache=false)=>{
 const item=await get(path,{access:'private',useCache})
 return item?{data:await new Response(item.stream).json(),etag:item.blob.etag}:null
}
async function write(path,data,previous){
 const obj=await put(path,JSON.stringify(data),{access:'private',contentType:'application/json',cacheControlMaxAge:60,addRandomSuffix:false,...(previous?{allowOverwrite:true,ifMatch:previous}:{})})
 return obj.etag
}
const sessionCookie=(token,age)=>cookie+'='+token+'; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age='+age
const safeObj=o=>o&&typeof o==='object'&&!Array.isArray(o)
function validState(s){
 if(!safeObj(s)||!safeObj(s.checks)||!safeObj(s.mastered)||!Array.isArray(s.notes)||!Array.isArray(s.tasks)||!safeObj(s.bank)||!Array.isArray(s.bank.log))return false
 if(s.cards!==undefined&&(!Array.isArray(s.cards)||!s.cards.every(c=>safeObj(c)&&typeof c.id==='string'&&typeof c.front==='string'&&typeof c.back==='string')))return false
 if(!s.notes.every(n=>safeObj(n)&&typeof n.id==='string'&&typeof n.title==='string'&&typeof n.body==='string'&&/^\d{4}-\d\d-\d\d$/.test(n.date)))return false
 if(!s.tasks.every(t=>safeObj(t)&&typeof t.id==='string'&&typeof t.txt==='string'&&/^\d{4}-\d\d-\d\d$/.test(t.date)))return false
 return true
}
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
const members='conta/alunos.json'
const inviteTTL=7*86400000
const freshCode=()=>randomBytes(32).toString('base64url')
const newGroup=()=>({users:[],passes:[]})
const nameKey=s=>s.trim().normalize('NFC').toLowerCase().normalize('NFC')
const validName=s=>typeof s==='string'&&s.trim().length>0&&s.length<=160&&!/[\u0000-\u001f\u007f-\u009f]/u.test(s)
function createPass(group,now){
 const code=freshCode()
 group.passes=group.passes.filter(p=>now<p.until).slice(-9)
 group.passes.push({id:hash(code),until:now+inviteTTL})
 return code
}
function redeem(group,code,student,now){
 if(typeof code!=='string'||code.length!==43)return false
 const i=group.passes.findIndex(p=>p.id===hash(code)&&p.until>now)
 if(i===-1)return false
 group.passes.splice(i,1)
 student.access=true
 return true
}
async function library(admin){
 const [lib,files]=await Promise.all([read('leitura/acervo.json',true),read('leitura/documentos.json',true)])
 if(!lib||!files)throw Error('acervo')
 function book(x){
  if(!x)return null
  const original=x.url.split('/')[5],key=hash(original)
  if(!files.data[key])return null
  return {titulo:x.titulo,area:x.area,id:admin?original:key,url:'/api/atlas?op=book&id='+key}
 }
 const out={atlas:1,capitulos:lib.data.capitulos.map(book).filter(Boolean),complementos:lib.data.complementos.map(book).filter(Boolean),dias:{}}
 for(const [day,d] of Object.entries(lib.data.dias)){
  out.dias[day]={cap:book(d.cap),res:book(d.res),trechos:d.trechos,secoes:d.secoes,pdf:'/api/atlas?op=pdf&day='+day}
 }
 return out
}
// Questões das provas na memória do servidor, para o Brain ler a questão certa
let bankCopy=null,bankWait=null
const examBank=()=>bankWait??=readBank().finally(()=>bankWait=null)
async function readBank(){
 const path=(await exams())?.data.banco
 if(!path||!/^provas\/banco-[a-f0-9]{16}\.json\.gz$/.test(path))return null
 if(bankCopy?.path!==path){
  const doc=await get(path,{access:'private'})
  if(!doc)return null
  const b=JSON.parse(gunzipSync(Buffer.from(await new Response(doc.stream).arrayBuffer())))
  bankCopy={path,b,byId:new Map(b.q.map(q=>[q[0],q]))}
 }
 return bankCopy
}
async function examQuestion(id){
 const bank=await examBank(),b=bank?.b,q=bank?.byId.get(id)
 if(!q)return null
 return {topic:b.temas[q[3]].slice(1).join(' · '),text:q[4],options:q[5].map((o,i)=>o||'(figura)'),answer:[...q[6]].map(c=>q[5]['ABCDE'.indexOf(c)]||'Alternativa '+c).join(' ou '),right:[...q[6]].map(c=>'ABCDE'.indexOf(c)),passages:q[10].map(i=>b.trechos[i][2])}
}
const line=(v,n)=>typeof v==='string'?v.slice(0,n):''
async function studyQuestion(body){
 const id=line(body.id,60)
 if(id.startsWith('p-'))return examQuestion(id)
 const q=body.q
 if(!safeObj(q)||typeof q.text!=='string'||!Array.isArray(q.options))return null
 const options=q.options.slice(0,5).map(o=>line(o,600)),right=+q.right
 if(!(right>=0&&right<options.length))return null
 return {topic:line(q.topic,120),text:line(q.text,3000),options,answer:options[right],right:[right],why:line(q.why,2000),passages:[]}
}
// Ranking: só questões de residência, cada uma conta uma vez por período, pela primeira resposta
const dayOf=t=>new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo'}).format(t)
const back=(d,n)=>new Date(Date.parse(d+'T12:00:00Z')-n*86400000).toISOString().slice(0,10)
function points(log,byId,from){
 const seen=new Set();let pts=0,n=0,ok=0
 for(const a of log){
  if(a.date<from||seen.has(a.id))continue
  seen.add(a.id);n++
  if(byId.get(a.id)[6].includes('ABCDE'[a.pick])){ok++;pts+=10}else pts+=2
 }
 return {pts,n,ok}
}
function standing(state,byId,now){
 const today=dayOf(now),raw=state?.bank?.log
 const log=(Array.isArray(raw)?raw:[]).filter(a=>safeObj(a)&&byId.has(a.id)&&[0,1,2,3,4].includes(a.pick)&&/^\d{4}-\d\d-\d\d$/.test(a.date)&&a.date<=today)
 const days=new Set(log.map(a=>a.date)),week=(new Date(today+'T12:00:00Z').getUTCDay()+6)%7
 let d=days.has(today)?today:back(today,1),dias=0
 while(days.has(d)){dias++;d=back(d,1)}
 return {w:points(log,byId,back(today,week)),m:points(log,byId,today.slice(0,8)+'01'),t:points(log,byId,''),dias}
}
const cleanNick=v=>line(v,60).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/g,'').replace(/\s+/g,' ').trim().slice(0,24)
const recent=new Map()
function tooFast(who,now){
 const list=(recent.get(who)||[]).filter(t=>now-t<60000)
 if(list.length>=8)return true
 list.push(now);recent.set(who,list)
 return false
}
const exams=async()=>{
 const item=await get('provas/indice.json',{access:'private'})
 return item?{data:await new Response(item.stream).json()}:null
}
export default async function handler(req,res){
 res.setHeader('Cache-Control','private, no-store, max-age=0')
 res.setHeader('Vercel-CDN-Cache-Control','no-store')
 res.setHeader('Vary','Cookie')
 res.setHeader('X-Content-Type-Options','nosniff')
 res.setHeader('X-Frame-Options','DENY')
 res.setHeader('Cross-Origin-Resource-Policy','same-origin')
 res.setHeader('Referrer-Policy','no-referrer')
 const json=(status,data)=>{res.statusCode=status;res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(data))}
 const fail=status=>json(status,{ok:false})
 try{
  if(req.headers.host!==new URL(origin).host)return fail(403)
  const url=new URL(req.url,origin), op=url.searchParams.get('op'), post=req.method==='POST'
  if(post){
   if(req.headers.origin!==origin||req.headers['x-atlas']!=='1'||!/^application\/json\b/i.test(req.headers['content-type']||''))return fail(403)
   if(!safeObj(req.body))return fail(400)
   if(Buffer.byteLength(JSON.stringify(req.body))>(op==='save'?2500000:['cards','ask'].includes(op)?24000:8192))return fail(413)
  }else if(req.method!=='GET')return fail(405)
  const token=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(v=>v.startsWith(cookie+'='))?.slice(cookie.length+1)
  const starting=post&&['activate','login','register'].includes(op)
  if(!starting&&!token)return fail(401)
  const now=Date.now()
  const credentials=starting?req.body:{}
  const {pass,invite}=credentials
  const login=typeof credentials.login==='string'?credentials.login.trim().normalize('NFC'):null
  if(starting&&(!validName(login)||typeof pass!=='string'||!pass.length||pass.length>512))return fail(400)
  // Estes dados ficam só no servidor até a conta ser conferida. Pedir antes economiza uma espera
  if(op==='load')Promise.allSettled([read('leitura/acervo.json',true),read('leitura/documentos.json',true),exams()])
  const early=op==='load'&&!post&&/^[\w-]{43}$/.test(token||'')?read('conta/progresso.json'):null;early?.catch(()=>{})
  if(['cards','ask','rank'].includes(op))examBank().catch(()=>{})
  const primary=starting||!token.startsWith('s.')?await read(account):null
  if((starting||!token.startsWith('s.'))&&!primary)return fail(503)
  const admin=starting?nameKey(login)===nameKey(primary.data.login):!!primary
  if(admin&&op==='register')return fail(409)
  if(!admin&&op==='activate')return fail(403)
  const roster=(!admin||['panel','permit','invite','cancel'].includes(op))?await read(members):null
  const group=roster?.data||newGroup()
  const saveGroup=()=>write(members,group,roster?.etag)
  const sid=token&&hash(token)
  let user=admin?primary.data:group.users.find(u=>starting?nameKey(u.login)===nameKey(login):u.sessions.some(s=>s.id===sid&&s.until>now))
  if(op==='register'&&post){
   if(user)return fail(409)
   if(group.users.length>=100)return fail(429)
   const ip=hash((req.headers['x-vercel-forwarded-for']||req.headers['x-real-ip']||'local')+Math.floor(now/3600000))
   if(group.users.filter(u=>u.ip===ip).length>=5)return fail(429)
   user={login,access:false,uid:freshCode(),sessions:[],ip}
   group.users.push(user)
  }
  if(!user)return fail(401)
  const sessions=(user.sessions||[]).filter(s=>s.until>now)
  const saveUser=()=>admin?write(account,user,primary.etag):saveGroup()
  if(starting){
   if(op==='activate'||op==='register'){
    if(op==='activate'){
     if(user.password||!user.invite||user.expires<now||typeof invite!=='string'||!timingSafeEqual(Buffer.from(user.invite),Buffer.from(hash(invite))))return fail(403)
     delete user.invite;delete user.expires
    }
    user.salt=randomBytes(24).toString('hex')
    user.password=(await passwordKey(pass,user.salt)).toString('hex')
   }else{
    if(!user.password)return fail(401)
    if(user.blocked>now)return fail(429)
    const computed=await passwordKey(pass,user.salt)
    if(!timingSafeEqual(computed,Buffer.from(user.password,'hex'))){
     user.failures=(user.failures||0)+1
     if(user.failures>=6){user.blocked=now+600000;user.failures=0}
     await saveUser();return fail(401)
    }
   }
   if(invite&&!admin&&!user.access&&!redeem(group,invite,user,now))return fail(403)
   const fresh=(admin?'':'s.')+freshCode()
   user.sessions=sessions.filter(s=>s.id!==sid).slice(-9).concat({id:hash(fresh),until:now+lifetime*1000})
   user.failures=0;user.blocked=0
   await saveUser()
   res.setHeader('Set-Cookie',sessionCookie(fresh,lifetime))
   return json(200,{ok:true})
  }
  if(!sessions.some(s=>s.id===sid))return fail(401)
  const access=admin||user.access===true
  const progress=admin?'conta/progresso.json':'conta/estudo/'+user.uid+'.json'
  if(op==='logout'&&post){
   user.sessions=sessions.filter(s=>s.id!==sid)
   await saveUser()
   res.setHeader('Set-Cookie',sessionCookie('',0))
   return json(200,{ok:true})
  }
  if(['panel','permit','invite','cancel'].includes(op)){
   if(!admin)return fail(403)
   if(op==='panel'&&!post)return json(200,{ok:true,students:group.users.map(({login,access})=>({login,access})),unused:group.passes.filter(p=>p.until>now).length})
   if(!post)return fail(405)
   if(op==='invite'){
    const code=createPass(group,now)
    await saveGroup()
    return json(200,{ok:true,code})
   }
   if(op==='permit'){
    const u=group.users.find(u=>u.login===req.body.login)
    if(!u||typeof req.body.access!=='boolean')return fail(400)
    u.access=req.body.access
   }else if(op==='cancel')group.passes=[]
   else return fail(405)
   await saveGroup()
   return json(200,{ok:true})
  }
  if(op==='redeem'&&post&&!admin){
   if(!access&&!redeem(group,req.body.code,user,now))return fail(403)
   if(!access)await saveGroup()
   return json(200,{ok:true})
  }
  if(op==='load'&&!post){
   const [p,lib,bank]=await Promise.all([admin&&early||read(progress),access?library(admin):{capitulos:[],complementos:[],dias:{}},access?exams().catch(()=>null):null])
   if(bank)lib.provas=bank.data.provas.map(({slug,nome,banca,ano,total})=>({slug,nome,banca,ano,total}))
   return json(200,{login:user.login,admin,access,lib,bank:bank?.data.v||null,state:p?.data||null,version:p?.etag||null})
  }
  if(op==='rank'&&!post){
   if(!access)return fail(403)
   const group=roster?.data||(await read(members,true))?.data||newGroup(),byId=(await examBank())?.byId
   if(!byId)return fail(503)
   const people=[{path:'conta/progresso.json',me:admin},...group.users.filter(u=>u.access===true&&u.uid).map(u=>({path:'conta/estudo/'+u.uid+'.json',me:!admin&&u.uid===user.uid}))]
   const rows=await Promise.all(people.map(async p=>{
    const s=(await read(p.path,!p.me).catch(()=>null))?.data,nick=cleanNick(s?.perfil?.nick)
    // Quem não escolheu um nome não aparece para os outros
    return p.me||nick?{me:p.me,nick,bicho:line(s?.perfil?.bicho,8),...standing(s,byId,now)}:null
   }))
   return json(200,{ok:true,rows:rows.filter(Boolean)})
  }
  if(['bank','fig','prova'].includes(op)&&!post){
   if(!access)return fail(403)
   const id=url.searchParams.get('id')||''
   const index=op==='fig'?null:(await exams())?.data
   if(op!=='fig'&&!index)return fail(404)
   const pdf=op==='prova'&&index.provas.find(p=>p.slug===id)?.pdf
   const path=op==='bank'?index.banco:op==='fig'?/^[a-f0-9]{24}$/.test(id)&&'provas/fig/'+id+'.webp':pdf
   if(!path||!/^provas\/(?:banco-[a-f0-9]{16}\.json\.gz|fig\/[a-f0-9]{24}\.webp|pdf\/[a-f0-9]{64}\.pdf)$/.test(path))return fail(404)
   // O navegador guarda uma cópia, mas confirma o acesso com o servidor antes de usar
   const tag='"'+hash(path).slice(0,32)+'"'
   res.setHeader('Cache-Control',op==='fig'?'private, max-age=3600':'private, no-cache')
   res.setHeader('ETag',tag)
   if(req.headers['if-none-match']===tag){res.statusCode=304;res.end();return}
   const doc=await get(path,{access:'private'})
   if(!doc){res.removeHeader('ETag');res.setHeader('Cache-Control','private, no-store');return fail(404)}
   res.setHeader('Content-Type',op==='bank'?'application/json; charset=utf-8':op==='fig'?'image/webp':'application/pdf')
   if(op==='bank')res.setHeader('Content-Encoding','gzip')
   if(op==='prova')res.setHeader('Content-Disposition','inline; filename="Prova-'+id+'.pdf"')
   res.statusCode=200
   await pipeline(Readable.fromWeb(doc.stream),res)
   return
  }
  if(['cards','ask'].includes(op)&&post){
   if(!access)return fail(403)
   if(tooFast(sid,now))return fail(429)
   const q=req.body.id?await studyQuestion(req.body):null
   if(req.body.id&&!q)return fail(404)
   try{
    if(op==='cards'){
     if(!q)return fail(400)
     const pick=Number.isInteger(req.body.pick)&&!q.right.includes(req.body.pick)?q.options[req.body.pick]:''
     const avoid=(Array.isArray(req.body.avoid)?req.body.avoid:[]).slice(-30).map(t=>line(t,420)).filter(Boolean)
     return json(200,{ok:true,cards:await writeCards({...q,pick,avoid})})
    }
    const messages=(Array.isArray(req.body.messages)?req.body.messages:[]).slice(-8).filter(safeObj).map(m=>({me:m.me===true,text:line(m.text,2400).trim()})).filter(m=>m.text)
    if(!messages.length||!messages.at(-1).me)return fail(400)
    const context=q?'Tema: '+q.topic+'\n'+q.text+'\n'+q.options.map((o,i)=>'ABCDE'[i]+') '+o).join('\n')+'\nGabarito: '+q.answer+(q.why?'\n'+q.why:''):''
    return json(200,{ok:true,text:await answerQuestion({context,messages})})
   }catch(err){
    if(err instanceof BrainBusy)return json(502,{ok:false,brain:true})
    throw err
   }
  }
  if(op==='book'&&!post){
   if(!access)return fail(403)
   const id=url.searchParams.get('id')
   if(!/^[a-f0-9]{64}$/.test(id))return fail(404)
   const path=(await read('leitura/documentos.json',true))?.data[id]
   if(!/^leitura\/arquivos\/[a-f0-9]{64}\.pdf$/.test(path))return fail(404)
   const doc=await get(path,{access:'private'})
   if(!doc)return fail(404)
   res.setHeader('Content-Type','application/pdf')
   res.setHeader('Content-Disposition','inline; filename="CAOS-'+id.slice(0,10)+'.pdf"')
   res.statusCode=200
   await pipeline(Readable.fromWeb(doc.stream),res)
   return
  }
  if(op==='pdf'&&!post){
   if(!access)return fail(403)
   const day=url.searchParams.get('day')
   if(!/^\d{4}-\d\d-\d\d$/.test(day))return fail(404)
   const path=(await read('leitura/acervo.json',true))?.data.dias[day]?.pdf
   if(!path||!/^leitura\/\d{4}-\d\d-\d\d-[\da-f]{20}\.pdf$/.test(path))return fail(404)
   const doc=await get(path,{access:'private',useCache:false})
   if(!doc)return fail(404)
   res.setHeader('Content-Type','application/pdf')
   res.setHeader('Content-Disposition','inline; filename="CAOS-'+day+'.pdf"')
   res.statusCode=200;return res.end(Buffer.from(await new Response(doc.stream).arrayBuffer()))
  }
  if(op==='save'&&post){
   if(req.body.login!==user.login)return fail(401)
   const {version,state}=req.body
   if(!validState(state))return fail(400)
   const p=await read(progress)
   // Página antiga aberta não conhece as provas e apagaria essas respostas. Ela precisa ser recarregada.
   if(!(req.body.client>=3)&&JSON.stringify(p?.data.bank||'').includes('"p-'))return fail(426)
   if(version!==(p?.etag||null))return json(409,{version:p?.etag||null,state:p?.data||null})
   try{
    const etag=await write(progress,state,p?.etag)
    return json(200,{version:etag})
   }catch(err){
    if(err instanceof BlobPreconditionFailedError||!p){
     const latest=await read(progress)
     if(latest)return json(409,{version:latest.etag,state:latest.data})
    }
    throw err
   }
  }
  return fail(404)
 }catch(err){if(res.headersSent){res.destroy();return}return fail(err instanceof BlobPreconditionFailedError?409:503)}
}