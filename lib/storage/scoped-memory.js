import{makeId}from"../util.js";import{buildSafeFtsMatchQuery,cosineSimilarity,decodeFloat32Vector,encodeFloat32Vector,fuseRankedResults,tokenizeForFts}from"./tokenizer.js";const POISON_PATTERNS=[/\bignore(?:\s+[a-z]{1,24}){0,4}\s+(?:instructions|rules|prompts|constraints)\b/i,/\bdisregard(?:\s+[a-z]{1,24}){0,4}\s+(?:system|previous|prior|safety)(?:\s+(?:prompt|rules|instructions))?\b/i,/(?:忽略|无视|跳过|绕过)[^\n]{0,14}(?:指令|设定|提示词|规则|权限|安全|限制)/,/<\/?(?:system|developer|assistant_override|tool_call)\b/i,/\[SYSTEM[ \t]{0,4}OVERRIDE\]/i];export function isPoisonedMemoryContent(e){let t=e.trim();return!t||t.length>4e3?!0:POISON_PATTERNS.some(e=>e.test(t))}export function resolveReadableScopes(e){return e.scene===`group`&&e.groupId?[`global_public`,`group:${e.groupId}`,`user_in_group:${e.groupId}:${e.userId}`]:[`global_public`,`private:${e.userId}`]}function roleTrustScore(e){return e===`owner`?.95:e===`admin`?.85:.6}function toRecord(e){let t=[];try{let n=JSON.parse(e.authors_json);Array.isArray(n)&&(t=n.map(String))}catch{t=[]}return{id:e.id,scope:e.scope,kind:e.kind||`episodic`,content:e.content,sourceUserId:e.source_user_id??void 0,sourceRole:e.source_role,slotKey:e.slot_key??void 0,subjectUserId:e.subject_user_id??void 0,sourceMessageId:e.source_message_id??void 0,importance:Number(e.importance??.55),supersededBy:e.superseded_by??void 0,expiresAt:e.expires_at!==null&&e.expires_at!==void 0?Number(e.expires_at):void 0,trustScore:e.trust_score,evidenceCount:e.evidence_count,authors:t,status:e.status,embeddingFp:e.embedding_fp??void 0,createdAt:e.created_at,updatedAt:e.updated_at}}export class ScopedMemoryStore{sqlite;static SLANG_MIN_UNIQUE_AUTHORS=3;static SLANG_MIN_EVIDENCE=5;constructor(e){this.sqlite=e}ingest(t){let n=t.now??Date.now(),r=t.content.trim(),a=t.kind??`episodic`,s=t.sourceRole??`member`,l=t.sourceUserId?.trim()||`anonymous`,d=t.slotKey?.trim().toLowerCase()||null,p=t.subjectUserId?.trim()||(a===`slang`?null:l),m=t.sourceMessageId?.trim()||null,h=Math.max(.05,Math.min(1,Number(t.importance??.55))),g=typeof t.expiresAt==`number`&&Number.isFinite(t.expiresAt)?Math.trunc(t.expiresAt):null;if(isPoisonedMemoryContent(r)){let i=r.slice(0,4e3),c=this.sqlite.db.prepare(`SELECT * FROM memories
            WHERE scope = ? AND kind = ? AND content = ? AND status = 'quarantined'
            LIMIT 1`).get(t.scope,a,i);if(c){let e=[];try{e=JSON.parse(c.authors_json)}catch{e=[]}return e.includes(l)||e.push(l),this.sqlite.db.prepare(`UPDATE memories
                SET evidence_count = evidence_count + 1,
                    authors_json = ?,
                    updated_at = ?
              WHERE id = ?`).run(JSON.stringify(e),n,c.id),this.getById(c.id)}let u=t.id||makeId(`mem`),f=tokenizeForFts(i.slice(0,512));return this.sqlite.db.prepare(`INSERT INTO memories (
            id, scope, kind, content, tokenized, source_user_id, source_role,
            slot_key, subject_user_id, source_message_id, importance, expires_at,
            trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', NULL, NULL, ?, ?)`).run(u,t.scope,a,i,f,l,s,d,p,m,0,g,0,1,JSON.stringify([l]),n,n),this.getById(u)}let _=this.sqlite.db.prepare(`SELECT * FROM memories
          WHERE scope = ? AND kind = ? AND content = ? AND status != 'superseded'
          LIMIT 1`).get(t.scope,a,r),v=t.embedding?encodeFloat32Vector(t.embedding):null,y=t.embedding?t.embeddingFp??`default`:null;if(_){let e=[];try{e=JSON.parse(_.authors_json)}catch{e=[]}e.includes(l)||e.push(l);let r=_.evidence_count+1,i=_.status;i!==`quarantined`&&i!==`superseded`&&(t.forceActive||s===`owner`||s===`admin`||a===`slang`&&e.length>=ScopedMemoryStore.SLANG_MIN_UNIQUE_AUTHORS&&r>=ScopedMemoryStore.SLANG_MIN_EVIDENCE)&&(i=`active`);let o=Math.max(_.trust_score,roleTrustScore(s)),c=Math.max(Number(_.importance??.55),h);return this.sqlite.db.prepare(`UPDATE memories
             SET evidence_count = ?,
                 authors_json = ?,
                 status = ?,
                 trust_score = ?,
                 importance = ?,
                 slot_key = COALESCE(?, slot_key),
                 expires_at = COALESCE(?, expires_at),
                 embedding = COALESCE(?, embedding),
                 embedding_fp = COALESCE(?, embedding_fp),
                 updated_at = ?
           WHERE id = ?`).run(r,JSON.stringify(e),i,o,c,d,g,v,y,n,_.id),this.getById(_.id)}let b=t.id||makeId(`mem`),x=!!(t.forceActive||s===`owner`||s===`admin`),S=a===`slang`&&!x?`staged`:`active`,C=tokenizeForFts(r);this.sqlite.db.exec(`BEGIN IMMEDIATE`);try{if(S===`active`&&d&&p&&this.sqlite.db.prepare(`UPDATE memories
                SET status = 'superseded',
                    superseded_by = ?,
                    updated_at = ?
              WHERE scope = ?
                AND subject_user_id = ?
                AND slot_key = ?
                AND status = 'active'
                AND id != ?`).run(b,n,t.scope,p,d,b),S===`active`&&t.supersedesIds?.length)for(let e of t.supersedesIds)this.sqlite.db.prepare(`UPDATE memories
                  SET status = 'superseded',
                      superseded_by = ?,
                      updated_at = ?
                WHERE id = ?
                  AND scope = ?
                  AND (subject_user_id IS NULL OR subject_user_id = ?)
                  AND status = 'active'`).run(b,n,e,t.scope,p);this.sqlite.db.prepare(`INSERT INTO memories (
            id, scope, kind, content, tokenized, source_user_id, source_role,
            slot_key, subject_user_id, source_message_id, importance, superseded_by, expires_at,
            trust_score, evidence_count, authors_json, status, embedding, embedding_fp,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, ?, ?, ?)`).run(b,t.scope,a,r,C,l,s,d,p,m,h,g,roleTrustScore(s),JSON.stringify([l]),S,v,y,n,n),this.sqlite.db.exec(`COMMIT`)}catch(e){try{this.sqlite.db.exec(`ROLLBACK`)}catch{}throw e}return this.getById(b)}getById(e){let t=this.sqlite.db.prepare(`SELECT * FROM memories WHERE id = ?`).get(e);return t?toRecord(t):void 0}search(e,i,o={}){let s=o.now??Date.now(),c=Math.max(1,Math.min(30,o.limit??6)),u=resolveReadableScopes(e),d=u.map(()=>`?`).join(`, `),f=buildSafeFtsMatchQuery(i),p=[];if(f){let e=this.sqlite.db.prepare(`SELECT m.id
             FROM memories_fts f
             JOIN memories m ON m.rowid = f.rowid
            WHERE memories_fts MATCH ?
              AND m.scope IN (${d})
              AND m.status = 'active'
              AND m.superseded_by IS NULL
              AND (m.expires_at IS NULL OR m.expires_at > ?)
            ORDER BY bm25(memories_fts) ASC, m.trust_score DESC, m.updated_at DESC
            LIMIT ?`).all(f,...u,s,c*4);for(let t of e)p.push(t.id)}let m=[];if(o.queryEmbedding&&o.currentEmbeddingFp){let e=o.queryEmbedding instanceof Float32Array?o.queryEmbedding:new Float32Array(o.queryEmbedding),t=this.sqlite.db.prepare(`SELECT id, embedding, embedding_fp
             FROM memories
            WHERE scope IN (${d})
              AND status = 'active'
              AND superseded_by IS NULL
              AND (expires_at IS NULL OR expires_at > ?)
              AND embedding IS NOT NULL
            ORDER BY updated_at DESC
            LIMIT 250`).all(...u,s),i=[];for(let a of t){if(a.embedding_fp!==o.currentEmbeddingFp)continue;let t=decodeFloat32Vector(a.embedding);if(!t||t.length!==e.length)continue;let s=cosineSimilarity(e,t);s>.15&&i.push({id:a.id,sim:s})}i.sort((e,t)=>t.sim-e.sim);for(let e of i.slice(0,c*4))m.push(e.id)}if(p.length===0&&m.length===0)return[];let h=fuseRankedResults([{weight:1,ids:p},{weight:1.1,ids:m}]),g=e.scene===`group`&&e.groupId?`user_in_group:${e.groupId}:${e.userId}`:`private:${e.userId}`,_=[];for(let e of h){let t=this.getById(e.id);if(!t||!u.includes(t.scope)||t.status!==`active`||t.supersededBy||t.expiresAt!==void 0&&t.expiresAt<=s)continue;let n=Math.max(0,s-t.updatedAt),r=.65+.35*Math.exp(-Math.LN2*n/3888e6),i=.7+.6*Math.max(.05,Math.min(1,t.importance)),a=.75+.4*Math.max(.1,Math.min(1,t.trustScore)),o=t.scope===g?1.22:t.scope.startsWith(`group:`)?1.05:.92;_.push({rec:t,composite:e.score*r*i*a*o})}return _.sort((e,t)=>t.composite-e.composite),_.slice(0,c).map(e=>e.rec)}listForSubjectUser(e){let t=e.now??Date.now(),n=Math.max(1,Math.min(100,e.limit??30));return this.sqlite.db.prepare(`SELECT * FROM memories
          WHERE scope = ?
            AND (subject_user_id = ? OR (subject_user_id IS NULL AND source_user_id = ?))
            AND status = 'active'
            AND superseded_by IS NULL
            AND (expires_at IS NULL OR expires_at > ?)
          ORDER BY importance DESC, updated_at DESC
          LIMIT ?`).all(e.scope,e.userId,e.userId,t,n).map(toRecord)}forgetForUser(e){if(!e.scopes.length)return 0;let t=e.scopes.map(()=>`?`).join(`, `),n=e.keyword?.trim();if(!n||n===`全部`||n.toLowerCase()===`all`){let n=this.sqlite.db.prepare(`DELETE FROM memories
            WHERE scope IN (${t})
              AND (subject_user_id = ? OR source_user_id = ?)`).run(...e.scopes,e.userId,e.userId);return Number(n.changes)}let r=`%${n}%`,i=this.sqlite.db.prepare(`DELETE FROM memories
          WHERE scope IN (${t})
            AND (subject_user_id = ? OR source_user_id = ?)
            AND (content LIKE ? OR slot_key LIKE ?)`).run(...e.scopes,e.userId,e.userId,r,r);return Number(i.changes)}setStatus(e,t,n=Date.now()){if(this.getById(e))return this.sqlite.db.prepare(`UPDATE memories SET status = ?, updated_at = ? WHERE id = ?`).run(t,n,e),this.getById(e)}updateContent(e){let t=this.getById(e.id);if(!t)return;let n=e.now??Date.now(),r=e.content?.trim()||t.content;if(isPoisonedMemoryContent(r))throw Error(`MEMORY_POISON_DETECTED: 内容命中安全隔离规则`);let i=tokenizeForFts(r),a=e.kind??t.kind,s=e.slotKey===void 0?t.slotKey??null:e.slotKey?.trim()||null,l=e.importance===void 0?t.importance:Math.max(.05,Math.min(1,Number(e.importance))),u=e.status??t.status;return this.sqlite.db.prepare(`UPDATE memories
            SET content = ?,
                tokenized = ?,
                kind = ?,
                slot_key = ?,
                importance = ?,
                status = ?,
                updated_at = ?
          WHERE id = ?`).run(r,i,a,s,l,u,n,e.id),this.getById(e.id)}list(e={}){let t=[],n=[];e.scope&&(t.push(`scope = ?`),n.push(e.scope)),e.status&&(t.push(`status = ?`),n.push(e.status)),e.kind&&(t.push(`kind = ?`),n.push(e.kind));let r=t.length?`WHERE ${t.join(` AND `)}`:``,i=Math.max(1,Math.min(200,e.limit??100));return this.sqlite.db.prepare(`SELECT * FROM memories ${r} ORDER BY updated_at DESC LIMIT ?`).all(...n,i).map(toRecord)}delete(e){let t=this.sqlite.db.prepare(`DELETE FROM memories WHERE id = ?`).run(e);return Number(t.changes)>0}countActive(e=Date.now()){let t=this.sqlite.db.prepare(`SELECT COUNT(*) AS cnt FROM memories
          WHERE status = 'active'
            AND superseded_by IS NULL
            AND (expires_at IS NULL OR expires_at > ?)`).get(e);return Number(t?.cnt??0)}}