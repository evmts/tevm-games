import { DurableObject } from "cloudflare:workers"
import { arcadeAgentTools, callArcadeAgentTool, validateAgentAction } from "./agent-commands.ts"
import { handleConversationMcp } from "./conversation-mcp.ts"
import { digest, equalDigest, errorResponse, fields, json, randomToken, reject, requiredString, tokenPattern } from "./conversation-http.ts"

const MINUTE = 60_000
const LEASE_MS = 5 * MINUTE
// Smithers attach decision 0173 bounds each separate stage of the person-approved grant.
const PAIR_MS = 10 * MINUTE
const CONSENT_MS = 2 * MINUTE
const EXCHANGE_MS = MINUTE
const GRANT_MS = 8 * 60 * MINUTE
const MAX_TURNS = 128
const turnKey = (v: unknown) => typeof v === "string" && /^[\w-]{1,80}$/.test(v) ? v : reject(400,"Invalid turn id")
const safeName = (v: unknown) => typeof v === "string" && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(v) ? v : reject(400,"Invalid agent name")
const mcp = (origin:string, id:string) => origin + "/api/conversations/" + id + "/mcp"
type Context = {route?:string; wallet?:string; game?:string}
type RemoteAction = {name:string; arguments:Record<string,string>}
type Reply = { text:string; actions:RemoteAction[] }
type Pair = {refHash:string; expiresAt:number; requestId?:string; name?:string; challenge?:string; fingerprint?:string; codeHash?:string; attempts:number; approved:boolean}
type Agent = {name:string; fingerprint:string; tokenHash:string; expiresAt:number}
type Session = {id:string; ownerHash:string; pair:Pair|null; agent:Agent|null}
type Turn = {id:string; text:string; context:string; created:number; status:string; lease:string|null; deadline:number; reply:string|null}
type Dispatch = {id:string; origin:string; source:string; op:string; credential:string|null; body:unknown}
function contextView(input: unknown): Context {
  if (input === undefined) return {}
  const record = fields(input,["route","wallet","game"])
  const out: Context = {}
  if (record.route !== undefined) {
    const route = requiredString(record.route,120,"context route")
    if (!/^(?:#?\/)?[a-zA-Z0-9/_:-]*$/.test(route)) reject(400,"Invalid context route")
    out.route = route
  }
  if (record.wallet !== undefined) {
    if (typeof record.wallet !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(record.wallet)) reject(400,"Invalid public wallet address")
    out.wallet = record.wallet.toLowerCase()
  }
  if (record.game !== undefined) out.game = requiredString(record.game,1000,"game context")
  return out
}
function display(turn:Turn, now:number) {
  const working = turn.status === "working" && turn.deadline <= now
  return {id:turn.id,text:turn.text,context:JSON.parse(turn.context),createdAt:turn.created,status:working ? "pending" : turn.status,reply:turn.reply ? JSON.parse(turn.reply) : null}
}
function code() {
  // Rejection sampling keeps all six-digit codes equally likely.
  const n = new Uint32Array(1)
  do { crypto.getRandomValues(n) } while (n[0] >= 4294000000)
  return String(n[0] % 1000000).padStart(6,"0")
}

export class ArcadeConversations extends DurableObject<unknown> {
  private readonly db = this.ctx.storage.sql
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx,env)
    this.db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, pair TEXT, agent TEXT);
      CREATE TABLE IF NOT EXISTS turns (cid TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, context TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL, lease TEXT, deadline INTEGER NOT NULL DEFAULT 0, reply TEXT, PRIMARY KEY(cid,id));
      CREATE TABLE IF NOT EXISTS limits (bucket TEXT PRIMARY KEY, window INTEGER NOT NULL, hits INTEGER NOT NULL);`)
  }
  // Serialize only short storage/crypto operations. Public chain reads run outside this critical section.
  private async locked<T>(f:()=>Promise<T>):Promise<T> {
    const outcome = await this.ctx.blockConcurrencyWhile(async()=>{
      try { return {ok:true as const, value:await f()} } catch(error) { return {ok:false as const,error} }
    })
    if (!outcome.ok) throw outcome.error
    return outcome.value
  }
  private rate(key:string, ms:number, max:number) {
    const window = Math.floor(Date.now()/ms)
    const {hits} = this.db.exec<{hits:number}>(`INSERT INTO limits VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN window=excluded.window THEN hits+1 ELSE 1 END,window=excluded.window RETURNING hits`,key,window).one()
    if (hits>max) reject(429,"Request limit reached; retry later")
  }
  private session(id:string):Session {
    const row = this.db.exec<{id:string;owner:string;pair:string|null;agent:string|null}>("SELECT * FROM sessions WHERE id=?",id).toArray()[0]
    if (!row) reject(404,"Conversation unavailable")
    const session:Session={id,ownerHash:row.owner,pair:row.pair ? JSON.parse(row.pair) : null,agent:row.agent ? JSON.parse(row.agent) : null}
    if (session.agent && !(session.agent.expiresAt > Date.now())) {
      session.agent=null
      this.ctx.storage.transactionSync(()=>{this.save(session);this.release(id)})
    }
    return session
  }
  private save(s:Session) { this.db.exec("UPDATE sessions SET pair=?,agent=? WHERE id=?",s.pair ? JSON.stringify(s.pair) : null,s.agent ? JSON.stringify(s.agent) : null,s.id) }
  private release(id:string) { this.db.exec("UPDATE turns SET status='pending',lease=NULL,deadline=0 WHERE cid=? AND status='working'",id) }
  private turn(id:string,key:string) { return this.db.exec<Turn>("SELECT * FROM turns WHERE cid=? AND id=?",id,key).toArray()[0] }
  private view(s:Session) {
    const now = Date.now(), p = s.pair
    const pairing = p && p.requestId && p.expiresAt>now && !p.approved ? {requestId:p.requestId,agentName:p.name,fingerprint:p.fingerprint,expiresAt:p.expiresAt} : null
    return {id:s.id,agent:s.agent ? {name:s.agent.name,fingerprint:s.agent.fingerprint,expiresAt:s.agent.expiresAt} : null,pairing,
      turns:this.db.exec<Turn>("SELECT * FROM turns WHERE cid=? ORDER BY created,rowid",s.id).toArray().map(t=>display(t,now))}
  }
  async fetch(request:Request) {
    try {
      if (new URL(request.url).hostname !== "conversation.internal" || request.method!=="POST") reject(404,"Not found")
      const r = await request.json<Dispatch>()
      const auth = r.credential ? await digest(r.credential) : ""
      if (r.op==="mcp") {
        const check = () => { const s=this.session(r.id); if (!s.agent || !equalDigest(s.agent.tokenHash,auth)) reject(401,"Agent credential required"); return s }
        await this.locked(async()=>{ check(); this.rate(r.id+":agent",MINUTE,160) })
        return await handleConversationMcp(r.body,arcadeAgentTools,async(name,args)=>{
          if (name.startsWith("conversation_")) return this.locked(()=>this.agentTool(check(),name,args))
          const ctx = await this.locked(async()=>{
            check(); this.rate(r.id+":tools",MINUTE,30)
            const active=this.db.exec<{context:string}>("SELECT context FROM turns WHERE cid=? AND status='working' AND deadline>? LIMIT 1",r.id,Date.now()).toArray()[0]
            return active ? JSON.parse(active.context) as Context : undefined
          })
          const result = await callArcadeAgentTool(name,args,ctx)
          await this.locked(async()=>{ check() }) // Honor revocation while a public read was in flight.
          return result
        })
      }
      return await this.locked(async()=>json(await this.dispatch(r,auth)))
    } catch(error) { return errorResponse(error) }
  }
  private async dispatch(r:Dispatch,auth:string) {
    const {id,op,body} = r, now = Date.now()
    if (op==="create") {
      const existing = this.db.exec<{owner:string}>("SELECT owner FROM sessions WHERE id=?",id).toArray()[0]
      if (existing) {
        if (!equalDigest(existing.owner,auth)) reject(401,"Owner credential required")
      } else {
        this.rate("new:"+r.source.slice(0,2),60*MINUTE,8); this.rate("created",24*60*MINUTE,192)
        if (this.db.exec<{n:number}>("SELECT COUNT(*) AS n FROM sessions").one().n>=12000) reject(503,"Conversation capacity reached")
        this.db.exec("INSERT INTO sessions(id,owner) VALUES(?,?)",id,auth)
      }
      return {id,mcpUrl:mcp(r.origin,id)}
    }
    const s = this.session(id)
    if (op==="start" || op==="exchange") return this.attach(r,s)
    if (!equalDigest(s.ownerHash,auth)) reject(401,"Owner credential required")
    this.rate(id+":owner",MINUTE,180)
    if (op==="read") return this.view(s)
    if (op==="pair") {
      fields(body,[]); this.rate(id+":pair",MINUTE,6)
      const attachRef = "ar1_"+id+randomToken()
      s.pair = {refHash:await digest(attachRef),expiresAt:now+PAIR_MS,attempts:0,approved:false}; this.save(s)
      return {attachRef,expiresAt:s.pair.expiresAt,mcpUrl:mcp(r.origin,id)}
    }
    if (op==="consent") {
      const b=fields(body,["requestId","approve","pairingCode"]), p=s.pair
      if (!p?.requestId || p.requestId!==b.requestId || p.approved || p.expiresAt<=now) reject(409,"Pairing unavailable")
      if (typeof b.approve!=="boolean") reject(400,"Choose approve or reject")
      if (!b.approve) { s.pair=null; this.save(s); return {approved:false} }
      if (typeof b.pairingCode!=="string" || !/^\d{6}$/.test(b.pairingCode) || !equalDigest(await digest(p.requestId+":"+b.pairingCode),p.codeHash ?? "")) {
        p.attempts++; if (p.attempts>=5) s.pair=null
        this.save(s); reject(403,"Pairing code did not match")
      }
      p.approved=true; p.expiresAt=Math.min(p.expiresAt,now+EXCHANGE_MS); delete p.codeHash; this.save(s); return {approved:true}
    }
    if (op==="revoke") {
      fields(body,[]); s.pair=null; s.agent=null
      this.ctx.storage.transactionSync(()=>{this.save(s);this.release(id)}); return {revoked:true}
    }
    if (op==="turns") {
      const b=fields(body,["id","text","context"]), key=turnKey(b.id), text=requiredString(b.text,4096,"turn text"), context=JSON.stringify(contextView(b.context))
      const old=this.turn(id,key)
      if (old) {
        if (old.text!==text || old.context!==context) reject(409,"Turn id already in use")
        return {turn:display(old,now)}
      }
      this.rate(id+":posts",MINUTE,20)
      if (this.db.exec<{n:number}>("SELECT COUNT(*) AS n FROM turns WHERE cid=?",id).one().n>=MAX_TURNS) reject(409,"Conversation is full")
      this.db.exec("INSERT INTO turns(cid,id,text,context,created,status) VALUES(?,?,?,?,?,'pending')",id,key,text,context,now)
      return {turn:display(this.turn(id,key)!,now)}
    }
    if (op==="cancel") {
      const key=turnKey(fields(body,["id"]).id), turn=this.turn(id,key)
      if (!turn) reject(404,"Turn unavailable")
      if (turn.status==="answered") reject(409,"Turn already answered")
      this.db.exec("UPDATE turns SET status='cancelled',lease=NULL,deadline=0 WHERE cid=? AND id=?",id,key)
      return {turn:display(this.turn(id,key)!,now)}
    }
    reject(404,"Not found")
  }
  private async attach(r:Dispatch,s:Session) {
    const isStart=r.op==="start", now=Date.now(), p=s.pair
    const b=fields(r.body,isStart ? ["attachRef","agentName","codeChallenge"] : ["attachRef","requestId","codeVerifier"])
    if (!p || typeof b.attachRef!=="string" || p.expiresAt<=now || !equalDigest(await digest(b.attachRef),p.refHash)) reject(404,"Unknown or expired attachment")
    this.rate(s.id+":attach",MINUTE,45)
    if (isStart) {
      if (p.requestId) reject(409,"Pairing already requested")
      const name=safeName(b.agentName), challenge=requiredString(b.codeChallenge,43,"PKCE S256 challenge")
      if (!tokenPattern.test(challenge)) reject(400,"Expected a base64url S256 challenge")
      const requestId=crypto.randomUUID(), pairingCode=code(), fingerprint=(await digest(challenge)).slice(0,12)
      Object.assign(p,{name,challenge,requestId,fingerprint,expiresAt:Math.min(p.expiresAt,now+CONSENT_MS),codeHash:await digest(requestId+":"+pairingCode)});this.save(s)
      return {requestId,pairingCode,fingerprint,expiresAt:p.expiresAt}
    }
    if (!p.requestId || b.requestId!==p.requestId) reject(404,"Unknown attachment request")
    if (typeof b.codeVerifier!=="string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(b.codeVerifier) || !equalDigest(await digest(b.codeVerifier),p.challenge ?? "")) reject(403,"Invalid PKCE verifier")
    if (!p.approved) reject(409,"Waiting for owner consent")
    const agentToken=randomToken()
    s.agent={name:p.name!,fingerprint:p.fingerprint!,tokenHash:await digest(agentToken),expiresAt:now+GRANT_MS};s.pair=null
    this.ctx.storage.transactionSync(()=>{this.release(s.id);this.save(s)})
    return {agentToken,mcpUrl:mcp(r.origin,s.id),expiresAt:s.agent.expiresAt}
  }
  private async agentTool(s:Session,name:string,input:unknown) {
    const cid=s.id,now=Date.now()
    if (name==="conversation_read") { fields(input,[]); const {id,agent,turns}=this.view(s); return {id,agent,turns} }
    if (name==="conversation_next") {
      fields(input,[])
      if (this.db.exec("SELECT id FROM turns WHERE cid=? AND status='working' AND deadline>? LIMIT 1",cid,now).toArray().length) return {turn:null}
      const next=this.db.exec<Turn>("SELECT * FROM turns WHERE cid=? AND (status='pending' OR (status='working' AND deadline<=?)) ORDER BY created,rowid LIMIT 1",cid,now).toArray()[0]
      if (!next) return {turn:null}
      const lease=randomToken(), expiresAt=now+LEASE_MS
      this.db.exec("UPDATE turns SET status='working',lease=?,deadline=? WHERE cid=? AND id=?",await digest(lease),expiresAt,cid,next.id)
      return {turn:display(this.turn(cid,next.id)!,now),lease,expiresAt}
    }
    const renew=name==="conversation_renew"
    if (!renew && name!=="conversation_respond") reject(400,"Unknown conversation tool")
    const b=fields(input,renew ? ["turnId","lease"] : ["turnId","lease","text","actions"])
    const key=turnKey(b.turnId), turn=this.turn(cid,key)
    if (!turn || typeof b.lease!=="string" || !tokenPattern.test(b.lease) || !equalDigest(await digest(b.lease),turn.lease ?? "")) reject(409,"No matching turn lease")
    if (renew) {
      if (turn.status!=="working" || turn.deadline<=now) reject(409,"Turn lease expired")
      const expiresAt=now+LEASE_MS;this.db.exec("UPDATE turns SET deadline=? WHERE cid=? AND id=?",expiresAt,cid,key);return {expiresAt}
    }
    const text=requiredString(b.text,8192,"reply text"), raw=b.actions===undefined ? [] : b.actions
    if (!Array.isArray(raw) || raw.length>3 || JSON.stringify(raw).length>4096) reject(400,"Invalid reply actions")
    const reply:Reply={text,actions:raw.map(action=>validateAgentAction(action))}
    const serialized=JSON.stringify(reply)
    if (turn.status==="answered" && turn.reply===serialized) return {turn:display(turn,now)}
    if (turn.status!=="working" || turn.deadline<=now) reject(409,"Turn lease expired or closed")
    this.db.exec("UPDATE turns SET status='answered',reply=?,deadline=0 WHERE cid=? AND id=?",serialized,cid,key)
    return {turn:display(this.turn(cid,key)!,now)}
  }
}
