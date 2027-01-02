export class GroupMessageLogStore{sqlite;maxMessagesPerGroup;retentionMs;writeCounter=0;constructor(e,t=300,n=24*36e5){this.sqlite=e,this.maxMessagesPerGroup=t,this.retentionMs=n}append(e){let t=e.text.trim();if(!t)return;let n=e.ts??Date.now();this.sqlite.db.prepare(`INSERT INTO group_message_log (
          group_id, message_id, user_id, user_name, is_bot, text, ts
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(e.groupId,e.messageId||`m_${n}`,e.userId,(e.userName??``).trim(),e.isBot?1:0,t.slice(0,800),n),this.writeCounter++,this.writeCounter%20==0&&this.pruneGroup(e.groupId,n)}pruneGroup(e,t=Date.now()){let n=t-this.retentionMs;this.sqlite.db.prepare(`DELETE FROM group_message_log WHERE group_id = ? AND ts < ?`).run(e,n),this.sqlite.db.prepare(`DELETE FROM group_message_log
          WHERE group_id = ?
            AND id NOT IN (
              SELECT id FROM group_message_log
               WHERE group_id = ?
               ORDER BY ts DESC, id DESC
               LIMIT ?
            )`).run(e,e,this.maxMessagesPerGroup)}listRecent(e,t={}){let n=Math.max(1,Math.min(this.maxMessagesPerGroup,t.limit??80)),r=[`group_id = ?`],i=[e];return t.onlyHuman&&r.push(`is_bot = 0`),typeof t.sinceTs==`number`&&(r.push(`ts >= ?`),i.push(t.sinceTs)),this.sqlite.db.prepare(`SELECT * FROM group_message_log
          WHERE ${r.join(` AND `)}
          ORDER BY ts DESC, id DESC
          LIMIT ?`).all(...i,n).reverse().map(e=>({id:Number(e.id),groupId:String(e.group_id),messageId:String(e.message_id),userId:String(e.user_id),userName:String(e.user_name??``),isBot:!!e.is_bot,text:String(e.text??``),ts:Number(e.ts??0)}))}}