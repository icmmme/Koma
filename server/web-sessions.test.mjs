import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { webSessions } from "./web-sessions.mjs";

const DAY = 86_400_000;
const request = cookie => ({headers: {cookie, "x-koma-web":"1", "sec-fetch-site":"same-origin"}});
function login(sessions, trusted, previous) {
  const req = request(previous);
  const res = new ServerResponse(req);
  assert.ok(sessions.login(req, res, trusted));
  const header = res.getHeader("Set-Cookie");
  assert.ok(header.endsWith(`Max-Age=${trusted ? 2592000 : 43200}`));
  return header.split(";")[0];
}

function fixture(t) {
  t.mock.timers.enable({apis:["Date"], now:Date.UTC(2026,0,1)});
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  return { sessions:webSessions(db,randomUUID()), writes:()=>db.prepare("SELECT total_changes() AS n").get().n };
}

test("ordinary login stays fixed, inactive trusted login expires at 30 days", t=>{
  const {sessions,writes} = fixture(t);
  const ordinary = request(login(sessions,false));
  const trusted = request(login(sessions,true));
  const n = writes();
  t.mock.timers.tick(DAY/2-1);
  assert.ok(sessions.allowRead(ordinary,new ServerResponse(ordinary)));
  t.mock.timers.tick(1);
  assert.equal(sessions.allowRead(ordinary,new ServerResponse(ordinary)),false);
  t.mock.timers.tick(30*DAY-DAY/2);
  assert.equal(sessions.allowRead(trusted,new ServerResponse(trusted)),false);
  assert.equal(writes(),n);
});

test("trusted reads refresh the cookie once per day and stop exactly 180 days after login", t=>{
  const {sessions,writes} = fixture(t);
  const req = request(login(sessions,true));
  const n = writes();
  function read(seconds) {
    const res = new ServerResponse(req);
    assert.ok(sessions.allowRead(req,res));
    const cookie = res.getHeader("Set-Cookie");
    if (seconds) assert.equal(cookie,`${req.headers.cookie}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`);
    else assert.equal(cookie,undefined);
  }
  t.mock.timers.tick(DAY-1);
  read();
  assert.equal(writes(),n);
  t.mock.timers.tick(1);
  read(30*86400);
  read();
  assert.equal(writes(),n+1);
  for (let i=0;i<8;i++) {
    t.mock.timers.tick(20*DAY);
    read((i===7?19:30)*86400);
  }
  t.mock.timers.tick(19*DAY-1);
  read();
  t.mock.timers.tick(1);
  assert.equal(sessions.allowRead(req,new ServerResponse(req)),false);
});

test("same-key restart retains both modes, logout and rotation remain effective after restart", t=>{
  const dir = mkdtempSync(join(tmpdir(),"koma-sessions-"));
  const path = join(dir,"collector.db.sessions");
  const key = randomUUID();
  let db;
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  function start(value) {
    db?.close();
    db = new DatabaseSync(path);
    return webSessions(db,value);
  }
  let sessions = start(key);
  const a = request(login(sessions,false));
  const b = request(login(sessions,true));
  sessions = start(key);
  const bytes = readFileSync(path);
  assert.ok(!bytes.includes(key) && !bytes.includes(b.headers.cookie.split("=")[1]));
  for (const req of [a,b]) assert.ok(sessions.allowRead(req,new ServerResponse(req)));
  const cross = request(b.headers.cookie);
  cross.headers["sec-fetch-site"]="cross-site";
  assert.equal(sessions.allowRead(cross,new ServerResponse(cross)),false);
  const logout = new ServerResponse(a);
  sessions.logout(a,logout);
  assert.match(logout.getHeader("Set-Cookie"),/Max-Age=0$/);
  sessions = start(key);
  assert.equal(sessions.allowRead(a,new ServerResponse(a)),false);
  assert.ok(sessions.allowRead(b,new ServerResponse(b)));
  sessions = start(randomUUID());
  assert.equal(sessions.allowRead(b,new ServerResponse(b)),false);
  sessions = start(key);
  assert.equal(sessions.allowRead(b,new ServerResponse(b)),false);
  const c = request(login(sessions,true));
  start(undefined);
  assert.equal(start(key).allowRead(c,new ServerResponse(c)),false);
});

test("at capacity, re-login replaces only that cookie and expiry frees slots", t=>{
  const {sessions} = fixture(t);
  const old = login(sessions,false);
  for (let i=1;i<64;i++) login(sessions,false);
  const other = request();
  assert.equal(sessions.login(other,new ServerResponse(other),false),false);
  const replacement = request(login(sessions,true,old));
  assert.equal(sessions.allowRead(request(old),new ServerResponse(other)),false);
  t.mock.timers.tick(DAY/2);
  assert.ok(sessions.login(other,new ServerResponse(other),false));
  assert.ok(sessions.allowRead(replacement,new ServerResponse(replacement)));
});
