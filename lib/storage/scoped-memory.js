import{makeId}from"../util.js";import{buildSafeFtsMatchQuery,cosineSimilarity,decodeFloat32Vector,encodeFloat32Vector,fuseRankedResults,tokenizeForFts}from"./tokenizer.js";const POISON_PATTERNS=[/ignore\s+([a-z]+\s+){0,4}(instructions|rules|prompts|constraints)/i,/disregard\s+([a-z]+\s+){0,4}(system|previous|prior|safety)\s*(prompt|rules|instructions)?/i,/(忽略|无视|跳过|绕过).{0,14}(指令|设定|提示词|规则|权限|安全|限制)/,/<\/?(system|developer|assistant_override|tool_call)\b/i,/\[SYSTEM\s*OVERRIDE\]/i];export function isPoisonedMemoryContent(e){let t=e.trim();return!t||t.length>4e3?!0:POISON_PATTERNS.some(e=>e.test(t))}export function resolveReadableScopes(e){return e.scene===`group`&&e.groupId?[`global_public`,`group:${e.groupId}`,`user_in_group:${e.groupId}:${e.userId}`]:[`global_public`,`private:${e.userId}`]}function roleTrustScore(e){return e===`owner`?.95:e===`admin`?.85:.6}function toRecord(e){let t=[];try{let n=JSON.parse(e.authors_json);Array.isArray(n)&&(t=n.map(String))}catch{t=[]}return{id:e.id,scope:e.scope,kind:e.kind||`episodic`,content:e.content,sourceUserId:e.source_user_id??void 0,sourceRole:e.source_role,trustScore:e.trust_score,evidenceCount:e.evidence_count,authors:t,status:e.status,embeddingFp:e.embedding_fp??void 0,createdAt:e.created_at,updatedAt:e.updated_at}}export class ScopedMemoryStore{sqlite;static SLANG_MIN_UNIQUE_AUTHORS=3;static SLANG_MIN_EVIDENCE=5;constructor(e){this.sqlite=e}ingest(t){let n=t.now??Date.now(),r=t.content.trim(),a=t.kind??`episodic`,s=t.sourceRole??`member`,l=t.sourceUserId?.trim()||`anonymous`;if(isPoisonedMemoryContent(r)){let i=t.id||makeId(`mem`),c=tokenizeForFts(r.slice(0,512));return this.sqlite.db.prepare(`INSERT INTO memories (
            id, scope, kind, content, tokenized, source_user_id, source_role,
            trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', NULL, NULL, ?, ?)`).run(i,t.scope,a,r.slice(0,4e3),c,l,s,0,1,JSON.stringify([l]),n,n),this.getById(i)}let d=this.sqlite.db.prepare(`SELECT * FROM memories WHERE scope = ? AND kind = ? AND content = ? LIMIT 1`).get(t.scope,a,r),p=t.embedding?encodeFloat32Vector(t.embedding):null,m=t.embedding?t.embeddingFp??`default`:null;if(d){let e=[];try{e=JSON.parse(d.authors_json)}catch{e=[]}e.includes(l)||e.push(l);let r=d.evidence_count+1,i=d.status;i!==`quarantined`&&(t.forceActive||s===`owner`||s===`admin`||a===`slang`&&e.length>=ScopedMemoryStore.SLANG_MIN_UNIQUE_AUTHORS&&r>=ScopedMemoryStore.SLANG_MIN_EVIDENCE)&&(i=`active`);let o=Math.max(d.trust_score,roleTrustScore(s));return this.sqlite.db.prepare(`UPDATE memories
             SET evidence_count = ?,
                 authors_json = ?,
                 status = ?,
                 trust_score = ?,
                 embedding = COALESCE(?, embedding),
                 embedding_fp = COALESCE(?, embedding_fp),
                 updated_at = ?
           WHERE id = ?`).run(r,JSON.stringify(e),i,o,p,m,n,d.id),this.getById(d.id)}let h=t.id||makeId(`mem`),g=!!(t.forceActive||s===`owner`||s===`admin`),_=a===`slang`&&!g?`staged`:`active`,v=tokenizeForFts(r);return this.sqlite.db.prepare(`INSERT INTO memories (
          id, scope, kind, content, tokenized, source_user_id, source_role,
          trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`).run(h,t.scope,a,r,v,l,s,roleTrustScore(s),JSON.stringify([l]),_,p,m,n,n),this.getById(h)}getById(e){let t=this.sqlite.db.prepare(`SELECT * FROM memories WHERE id = ?`).get(e);return t?toRecord(t):void 0}search(e,i,o={}){let s=Math.max(1,Math.min(30,o.limit??6)),c=resolveReadableScopes(e),u=c.map(()=>`?`).join(`, `),f=buildSafeFtsMatchQuery(i),p=[];if(f){let e=this.sqlite.db.prepare(`SELECT m.id
             FROM memories_fts f
             JOIN memories m ON m.rowid = f.rowid
            WHERE memories_fts MATCH ?
              AND m.scope IN (${u})
              AND m.status = 'active'
            ORDER BY bm25(memories_fts) ASC, m.trust_score DESC, m.updated_at DESC
            LIMIT ?`).all(f,...c,s*3);for(let t of e)p.push(t.id)}let m=[];if(o.queryEmbedding&&o.currentEmbeddingFp){let e=o.queryEmbedding instanceof Float32Array?o.queryEmbedding:new Float32Array(o.queryEmbedding),t=this.sqlite.db.prepare(`SELECT id, embedding, embedding_fp
             FROM memories
            WHERE scope IN (${u})
              AND status = 'active'
              AND embedding IS NOT NULL
            ORDER BY updated_at DESC
            LIMIT 250`).all(...c),i=[];for(let a of t){if(a.embedding_fp!==o.currentEmbeddingFp)continue;let t=decodeFloat32Vector(a.embedding);if(!t||t.length!==e.length)continue;let s=cosineSimilarity(e,t);s>.15&&i.push({id:a.id,sim:s})}i.sort((e,t)=>t.sim-e.sim);for(let e of i.slice(0,s*3))m.push(e.id)}if(p.length===0&&m.length===0)return this.sqlite.db.prepare(`SELECT * FROM memories
            WHERE scope IN (${u})
              AND status = 'active'
            ORDER BY trust_score DESC, updated_at DESC
            LIMIT ?`).all(...c,s).map(toRecord);let h=fuseRankedResults([{weight:1,ids:p},{weight:1.1,ids:m}]).slice(0,s),g=[];for(let e of h){let t=this.getById(e.id);t&&c.includes(t.scope)&&t.status===`active`&&g.push(t)}return g}list(e={}){let t=[],n=[];e.scope&&(t.push(`scope = ?`),n.push(e.scope)),e.status&&(t.push(`status = ?`),n.push(e.status));let r=t.length?`WHERE ${t.join(` AND `)}`:``,i=Math.max(1,Math.min(200,e.limit??100));return this.sqlite.db.prepare(`SELECT * FROM memories ${r} ORDER BY updated_at DESC LIMIT ?`).all(...n,i).map(toRecord)}delete(e){let t=this.sqlite.db.prepare(`DELETE FROM memories WHERE id = ?`).run(e);return Number(t.changes)>0}countActive(){let e=this.sqlite.db.prepare(`SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active'`).get();return Number(e?.cnt??0)}}