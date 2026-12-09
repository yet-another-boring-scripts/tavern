import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';

export const newInvite = () => randomBytes(5).toString('hex');
export const TEXT_CAT = 'Текстовые каналы';
export const VOICE_CAT = 'Голосовые каналы';

const CHANNELS_DDL = 'create table channels(id integer primary key, guild integer not null, name text not null, kind text not null, cat text not null default \'\', unique(guild, name))';

// Opens the database and brings any older layout (v0: one implicit server, no user_version) up to v1 in one transaction.
export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('pragma journal_mode = wal');
  if (db.prepare('pragma user_version').get().user_version < 1) migrate(db);
  if (db.prepare('pragma user_version').get().user_version < 2) migrate2(db);
  return db;
}

// v2: profiles, roles, friends, group DMs, webhooks, mutes, pins, topics, server icons and full-text search.
function migrate2(db) {
  db.exec('begin');
  try {
    db.exec(`
      alter table users add column status text not null default 'online';
      alter table users add column about text not null default '';
      alter table users add column custom text not null default '';
      alter table users add column avatar text;
      alter table users add column bot integer not null default 0;
      alter table messages add column pinned integer not null default 0;
      alter table channels add column topic text not null default '';
      alter table guilds add column icon text;
      alter table files add column ts integer not null default 0;
      create table roles(id integer primary key, guild integer not null, name text not null, color text not null default '', perms integer not null default 0, hoist integer not null default 0);
      create table member_roles(user integer not null, role integer not null, primary key(user, role));
      create table friends(a integer not null, b integer not null, req integer not null, state text not null, primary key(a, b));
      create table dm_members(ch integer not null, user integer not null, primary key(ch, user));
      create table webhooks(token text primary key, ch integer not null, user integer not null, name text not null);
      create table mutes(user integer not null, kind text not null, id integer not null, primary key(user, kind, id));
      create virtual table msg_fts using fts5(text, content='messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
      create trigger msg_ai after insert on messages begin insert into msg_fts(rowid, text) values (new.id, new.text); end;
      create trigger msg_ad after delete on messages begin insert into msg_fts(msg_fts, rowid, text) values ('delete', old.id, old.text); end;
      create trigger msg_au after update of text on messages begin
        insert into msg_fts(msg_fts, rowid, text) values ('delete', old.id, old.text);
        insert into msg_fts(rowid, text) values (new.id, new.text);
      end;
      insert into msg_fts(msg_fts) values ('rebuild');
      pragma user_version = 2;
    `);
    db.exec('commit');
  } catch (e) {
    db.exec('rollback');
    throw e;
  }
}

function migrate(db) {
  const exists = (t) => db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(t);
  const has = (t, c) => db.prepare(`pragma table_info(${t})`).all().some((x) => x.name === c);
  db.exec('begin');
  try {
    db.exec(`
      create table if not exists users(id integer primary key, name text not null, key text not null unique, hash text not null);
      create table if not exists sessions(token text primary key, user integer not null);
      create table if not exists guilds(id integer primary key, name text not null, owner integer, invite text not null unique);
      create table if not exists members(guild integer not null, user integer not null, role text not null default 'member', primary key(guild, user));
      create table if not exists dms(ch integer primary key, a integer not null, b integer not null, unique(a, b));
      create table if not exists reactions(msg integer not null, user integer not null, emoji text not null, primary key(msg, user, emoji));
      create table if not exists files(id text primary key, user integer not null, msg integer, name text not null, size integer not null, mime text not null);
      create table if not exists reads(user integer not null, ch integer not null, last integer not null, primary key(user, ch));
    `);
    if (!exists('channels')) db.exec(CHANNELS_DDL);
    else if (!has('channels', 'guild')) {
      db.exec('alter table channels rename to channels_old');
      db.exec(CHANNELS_DDL);
      db.exec(`insert into channels(id, guild, name, kind, cat) select id, 1, name, kind, case kind when 'voice' then '${VOICE_CAT}' else '${TEXT_CAT}' end from channels_old`);
      db.exec('drop table channels_old');
    }
    if (!exists('messages')) {
      db.exec('create table messages(id integer primary key, ch integer not null, thread integer, user integer not null, text text not null, ts integer not null, edited integer, reply integer)');
    } else {
      if (!has('messages', 'edited')) db.exec('alter table messages add column edited integer');
      if (!has('messages', 'reply')) db.exec('alter table messages add column reply integer');
    }
    db.exec('create index if not exists messages_ch on messages(ch, thread, id)');

    if (!db.prepare('select 1 from guilds').get()) { // guild 1 is the home server every new account joins
      const owner = db.prepare('select min(id) id from users').get().id;
      db.prepare('insert into guilds(id, name, owner, invite) values(1, ?, ?, ?)').run('Tavern', owner, newInvite());
      db.exec("insert into members(guild, user, role) select 1, id, 'member' from users");
      if (owner) db.prepare("update members set role = 'owner' where guild = 1 and user = ?").run(owner);
      if (!db.prepare('select 1 from channels').get()) {
        const add = db.prepare('insert into channels(guild, name, kind, cat) values(1, ?, ?, ?)');
        add.run('general', 'text', TEXT_CAT); add.run('random', 'text', TEXT_CAT); add.run('Lobby', 'voice', VOICE_CAT);
      }
    }
    db.exec('pragma user_version = 1');
    db.exec('commit');
  } catch (e) {
    db.exec('rollback');
    throw e;
  }
}
