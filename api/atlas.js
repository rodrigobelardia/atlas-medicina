import {get,put,BlobPreconditionFailedError} from '@vercel/blob'
import {createHash,randomBytes,scrypt,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'

const origin='https://atlas-medicina-umber.vercel.app'
const lifetime=21*86400
const cookie='__Host-atlas'
const account='conta/perfil.json', progress='conta/progresso.json'
const hash=v=>createHash('sha256').update(v).digest('hex')
const passwordKey=(v,salt)=>promisify(scrypt)(v,salt,64,{N:131072,r:8,p:1,maxmem:200*1024*1024})
const read=async path=>{
 const item=await get(path,{access:'private',useCache:false})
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
 if(!s.notes.every(n=>safeObj(n)&&typeof n.id==='string'&&typeof n.title==='string'&&typeof n.body==='string'&&/^\d{4}-\d\d-\d\d$/.test(n.date)))return false
 if(!s.tasks.every(t=>safeObj(t)&&typeof t.id==='string'&&typeof t.txt==='string'&&/^\d{4}-\d\d-\d\d$/.test(t.date)))return false
 return true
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
   if(Buffer.byteLength(JSON.stringify(req.body))>(op==='save'?2500000:3000))return fail(413)
  }else if(req.method!=='GET')return fail(405)
  const token=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(v=>v.startsWith(cookie+'='))?.slice(cookie.length+1)
  const starting=post&&['activate','login'].includes(op)
  if(!starting&&!token)return fail(401)
  const owner=await read(account)
  if(!owner)return fail(503)
  const user=owner.data, now=Date.now()
  const sessions=(user.sessions||[]).filter(s=>s.until>now)
  const sid=token&&hash(token)
  const logged=sessions.some(s=>s.id===sid)
  if(starting){
   const {login,pass,invite}=req.body
   if(typeof pass!=='string'||pass.length<12||pass.length>160||typeof login!=='string')return fail(400)
   if(op==='activate'){
    if(user.password||!user.invite||user.expires<now||typeof invite!=='string'||!timingSafeEqual(Buffer.from(user.invite),Buffer.from(hash(invite))))return fail(403)
    if(login!==user.login)return fail(403)
    user.salt=randomBytes(24).toString('hex')
    user.password=(await passwordKey(pass,user.salt)).toString('hex')
    delete user.invite;delete user.expires
   }else{
    if(!user.password||login.toLowerCase()!==user.login)return fail(401)
    if(user.blocked>now)return fail(429)
    const computed=await passwordKey(pass,user.salt)
    if(!timingSafeEqual(computed,Buffer.from(user.password,'hex'))){
     user.failures=(user.failures||0)+1
     if(user.failures>=6){user.blocked=now+600000;user.failures=0}
     await write(account,user,owner.etag);return fail(401)
    }
   }
   const fresh=randomBytes(32).toString('base64url')
   user.sessions=sessions.filter(s=>s.id!==sid).slice(-9).concat({id:hash(fresh),until:now+lifetime*1000})
   user.failures=0;user.blocked=0
   await write(account,user,owner.etag)
   res.setHeader('Set-Cookie',sessionCookie(fresh,lifetime))
   return json(200,{ok:true})
  }
  if(!logged)return fail(401)
  if(op==='logout'&&post){
   user.sessions=sessions.filter(s=>s.id!==sid)
   await write(account,user,owner.etag)
   res.setHeader('Set-Cookie',sessionCookie('',0));return json(200,{ok:true})
  }
  if(op==='load'&&!post){
   const [p,lib]=await Promise.all([read(progress),read('leitura/acervo.json')])
   if(!lib)return fail(503)
   for(const [day,d] of Object.entries(lib.data.dias))d.pdf='/api/atlas?op=pdf&day='+encodeURIComponent(day)
   return json(200,{login:user.login,lib:lib.data,state:p?.data||null,version:p?.etag||null})
  }
  if(op==='pdf'&&!post){
   const day=url.searchParams.get('day')
   if(!/^\d{4}-\d\d-\d\d$/.test(day))return fail(404)
   const path=(await read('leitura/acervo.json'))?.data.dias[day]?.pdf
   if(!path||!/^leitura\/\d{4}-\d\d-\d\d-[\da-f]{20}\.pdf$/.test(path))return fail(404)
   const doc=await get(path,{access:'private',useCache:false})
   if(!doc)return fail(404)
   res.setHeader('Content-Type','application/pdf')
   res.setHeader('Content-Disposition','inline; filename="Atlas-'+day+'.pdf"')
   res.statusCode=200;return res.end(Buffer.from(await new Response(doc.stream).arrayBuffer()))
  }
  if(op==='save'&&post){
   const {version,state}=req.body
   if(!validState(state))return fail(400)
   const p=await read(progress)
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
 }catch(err){return fail(err instanceof BlobPreconditionFailedError?409:503)}
}