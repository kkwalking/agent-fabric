import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, openSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Enrollment } from "./account-directory.js";

export function initialize(file:string,email:string,salt:string,hash:string) {
  closeSync(openSync(file,"wx",0o600));
  const db=new DatabaseSync(file);
  try {
    db.exec(`
      BEGIN;
      CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,nickname TEXT NOT NULL,avatar TEXT NOT NULL);
      CREATE TABLE credentials(userId TEXT PRIMARY KEY REFERENCES users,salt TEXT NOT NULL,hash TEXT NOT NULL);
      CREATE TABLE devices(id TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES users,identity TEXT NOT NULL);
      CREATE TABLE device_grants(deviceId TEXT PRIMARY KEY REFERENCES devices ON DELETE CASCADE,role TEXT,approved INTEGER,sharing INTEGER);
      CREATE TABLE sessions(deviceId TEXT PRIMARY KEY REFERENCES devices ON DELETE CASCADE,expires INTEGER NOT NULL);
      CREATE TABLE approval_requests(deviceId TEXT PRIMARY KEY REFERENCES devices ON DELETE CASCADE,created INTEGER NOT NULL);
      CREATE TABLE audit_logs(userId TEXT REFERENCES users,at INTEGER,actor TEXT,action TEXT,target TEXT);
      CREATE TABLE user_preferences(userId TEXT PRIMARY KEY REFERENCES users,preferences TEXT NOT NULL);
      CREATE TABLE nonces(nonce TEXT PRIMARY KEY,expires INTEGER NOT NULL);
    `);
    const id=randomUUID();
    db.prepare("INSERT INTO users VALUES(?,?,?,?)").run(id,email,email.split("@")[0],"");
    db.prepare("INSERT INTO credentials VALUES(?,?,?)").run(id,salt,hash);
    db.prepare("INSERT INTO user_preferences VALUES(?,?)").run(id,"{}");
    db.exec("COMMIT");
  } finally {db.close();}
}

export function controlStore(file:string) {
  chmodSync(file,0o600);
  const db=new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000");
  const user=db.prepare("SELECT id,email,nickname,avatar,salt,hash FROM users JOIN credentials ON users.id=credentials.userId").get() as
    {id:string;email:string;nickname:string;avatar:string;salt:string;hash:string};
  if(!user) throw Error("owner-required");
  const devices=db.prepare("SELECT identity,role,approved,sharing FROM devices JOIN device_grants ON devices.id=deviceId WHERE userId=?")
    .all(user.id).map(row=>({...JSON.parse(String(row.identity)),role:row.role,approved:!!row.approved,sharing:!!row.sharing})) as Enrollment[];
  const audit=db.prepare("INSERT INTO audit_logs VALUES(?,?,?,?,?)");
  return {
    data:{...user,devices},
    close:()=>db.close(),
    history:()=>db.prepare("SELECT at,actor,action,target FROM audit_logs WHERE userId=? ORDER BY rowid DESC LIMIT 30").all(user.id),
    nonce(value:string,now:number) {
      db.prepare("DELETE FROM nonces WHERE expires<?").run(now);
      return db.prepare("INSERT OR IGNORE INTO nonces VALUES(?,?)").run(value,now+120000).changes===1;
    },
    valid:(id:string,now:number)=>!!db.prepare("SELECT 1 FROM sessions WHERE deviceId=? AND expires>?").get(id,now),
    save(rows:Enrollment[],actor:string,action:string,target:string,profile:typeof user,now:number) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("UPDATE users SET nickname=?,avatar=? WHERE id=?").run(profile.nickname,profile.avatar,user.id);
        db.prepare("UPDATE credentials SET salt=?,hash=? WHERE userId=?").run(profile.salt,profile.hash,user.id);
        for(const {id} of db.prepare("SELECT id FROM devices WHERE userId=?").all(user.id)) {
          if(!rows.some(r=>r.id===id)) db.prepare("DELETE FROM devices WHERE id=?").run(id);
        }
        for(const {role,approved,sharing,...identity} of rows) {
          db.prepare("INSERT INTO devices VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET identity=excluded.identity")
            .run(identity.id,user.id,JSON.stringify(identity));
          db.prepare("INSERT OR REPLACE INTO device_grants VALUES(?,?,?,?)").run(identity.id,role,+approved,+sharing);
          if(approved) db.prepare("DELETE FROM approval_requests WHERE deviceId=?").run(identity.id);
          else db.prepare("INSERT OR IGNORE INTO approval_requests VALUES(?,?)").run(identity.id,now);
          if(identity.id===actor) db.prepare("INSERT OR REPLACE INTO sessions VALUES(?,?)").run(actor,now+30*86400000);
        }
        audit.run(user.id,now,actor,action,target);
        db.exec("COMMIT");
      } catch(e) {db.exec("ROLLBACK");throw e;}
    },
    renew:(id:string,now:number)=>db.prepare("UPDATE sessions SET expires=? WHERE deviceId=? AND expires<?").run(now+30*86400000,id,now+29*86400000)
  };
}
