// A player as the web is one: REST and STOMP, and a simple hand that plays by itself. And the database, to check what was recorded.
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const { URL: BASE_URL, BASE, MONGO, JWT, WEB } = process.env;
const { Client } = createRequire(WEB + '/package.json')('@stomp/stompjs');
const run = promisify(execFile);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A command in the rehearsal's machine, with the fakes first. */
export const machine = async (cmd) =>
  (await run('docker', ['exec', 'eras-ensayo-maquina', 'bash', '-c', 'export PATH=/opt/fake:/opt/eras/current/bin:$PATH; ' + cmd])).stdout.trim();
export const db = async (js) => JSON.parse((await run('docker', ['exec', MONGO, 'mongosh', '--quiet', BASE, '--eval', `print(EJSON.stringify((()=>{${js}})()))`])).stdout);
/** What is recorded of each player. */
export const tally = (players) =>
  db(`return ${JSON.stringify(players.map((p) => p.id))}.map(u=>{const k={_id:{$in:[u,ObjectId(u)]}},c=db.progression.findOne(k)?.counts??{},r=db.ranks.findOne(k),n=a=>db.activity_log.countDocuments({userId:u,action:a});
    return {partidas:db.matches.countDocuments({playerIds:u}),sinConexion:db.matches.countDocuments({playerIds:u,offline:true}),rango:r?.games??0,jugadas:c.GAME_PLAYED??0,ganadas:c.GAME_WON??0,misiones:db.missions.findOne(k)?.daily??{},inicio:n('ONLINE_GAME_START'),fin:n('ONLINE_GAME_END')}})`);

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(id) {
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: 'HS384', typ: 'JWT' })}.${b64({ sub: id, permissions: ['manage_decks'], token_version: 0, iat: now, exp: now + 3600 })}`;
  return `${head}.${createHmac('sha384', readFileSync(JWT)).update(head).digest('base64url')}`;
}

export class Player {
  errors = [];
  tried = new Set();
  /** Turns it plays before surrendering. At least one: a game given up before both have played counts for no mission (MissionEvents). */
  maxTurns = 1;
  turns = 0;
  constructor(i) {
    this.id = '6b50000000000000000000' + String(i + 1).padStart(2, '0');
    this.name = 'ensayo' + (i + 1);
    this.token = token(this.id);
  }
  async api(method, path, body) {
    const r = await fetch(BASE_URL + path, {
      method,
      headers: { Authorization: 'Bearer ' + this.token, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    const text = await r.text();
    try {
      return { s: r.status, j: JSON.parse(text) };
    } catch {
      return { s: r.status, j: text.slice(0, 200) };
    }
  }
  /** As the web: finding the game off, it waits for its health and asks again. */
  async game(method, path, body) {
    const t = Date.now();
    for (;;) {
      const r = await this.api(method, path, body);
      if (r.s !== 409 || r.j?.code !== 'GAME_OFF') return r;
      if (Date.now() - t > 90e3) throw new Error('el juego no enciende');
      this.waited = true;
      await sleep(1000);
    }
  }
  send(type, payload = {}) {
    if (this.client?.connected) this.client.publish({ destination: `/app/room/${this.room}/action`, body: JSON.stringify({ type, payload }) });
  }
  /** Into a room. {@code hold}: it gets ready and stops playing as soon as the game starts. */
  enter(room, deckId, { auto = true, hold = false } = {}) {
    Object.assign(this, { room, deckId, auto, hold, maintenance: null });
    return new Promise((ok, no) => {
      this.client = new Client({
        brokerURL: BASE_URL.replace('http', 'ws') + '/ws',
        connectHeaders: { Authorization: 'Bearer ' + this.token },
        reconnectDelay: 0,
        onStompError: (f) => no(new Error(f.headers.message)),
        onConnect: () => {
          this.client.subscribe(`/user/queue/room/${room}`, (m) => this.on(JSON.parse(m.body)));
          this.send('JOIN_ROOM', { deckId, username: this.name });
          ok();
        },
      });
      this.client.activate();
    });
  }
  drop() {
    this.last = '';
    this.client.forceDisconnect();
    return this.client.deactivate();
  }
  async leave() {
    this.send('LEAVE_ROOM');
    await sleep(300);
    await this.client.deactivate();
  }
  on(s) {
    if (s.event === 'MAINTENANCE') {
      this.maintenance = Date.now();
      this.auto = false;
      return;
    }
    if (s.error) {
      this.errors.push(s.error);
      if (this.state?.status === 'IN_PROGRESS' && this.auto) this.act(true);
      return;
    }
    this.state = s;
    const mine = s.status === 'IN_PROGRESS' && s.currentTurnUserId === this.id;
    if (mine && !this.mine) this.turns++;
    this.mine = mine;
    if (this.hold && s.status === 'IN_PROGRESS') this.auto = false;
    if (this.auto) this.act();
  }
  goOn() {
    this.hold = false;
    this.auto = true;
    this.act(true);
  }
  act(again) {
    const s = this.state;
    const me = s.players?.[this.id];
    if (!me) return;
    const key = [Object.keys(s.players).length, s.status, s.currentPhase, s.currentTurnUserId, s.prompt?.id, me.deckId, me.ready, s.eventLog?.length, s.timeline?.at?.(-1)?.seq, s.mulliganReady?.length, !!me.starterAside, !!s.chain, !!s.combat].join();
    if (key === this.last && !again) return;
    this.last = key;
    if (s.status === 'WAITING') {
      if (Object.keys(s.players).length < 2) return;
      if (!me.deckId) this.send('SET_DECK', { deckId: this.deckId });
      else if (!me.ready) this.send('SET_READY', { ready: true });
    } else if (s.status === 'SELECTING_STARTER') {
      if (!me.starterAside) this.send('SELECT_STARTER', { cardId: me.starterCardId });
    } else if (s.status === 'MULLIGAN') {
      if (!s.mulliganReady?.includes(this.id)) this.send('CONFIRM_MULLIGAN', { toBottom: [] });
    } else if (s.status === 'IN_PROGRESS') this.play(s, again);
  }
  play(s, again) {
    const p = s.prompt;
    if (p) {
      if (p.playerId !== this.id) return;
      // Its answer, once; refused (or crossed with an earlier move), another one a moment later
      if (this.asked !== p.id) Object.assign(this, { asked: p.id, answers: 0 });
      else if (!again || this.retrying) return;
      if (this.answers > 9) return void this.send('SURRENDER');
      const answer = () => {
        this.retrying = false;
        if (this.state.prompt?.id !== p.id) return;
        const ids = [...new Set([...(p.validIds ?? []), ...(p.effects ?? []).map((e) => e.effectId)])];
        const k = this.answers++;
        const n = Math.min(p.max, p.min + (k % 2));
        const from = ids.length ? (k >> 1) % ids.length : 0;
        this.send('RESOLVE_PROMPT', { promptId: p.id, chosen: [...ids.slice(from), ...ids.slice(0, from)].slice(0, n), order: [] });
      };
      if (!again) return void answer();
      this.retrying = true;
      setTimeout(answer, 150);
      return;
    }
    if (s.currentTurnUserId !== this.id || s.chain?.length || s.combat) return;
    if (this.turns > this.maxTurns) return void this.send('SURRENDER');
    const moves = [['summon', 'NORMAL_SUMMON', { x: 20, y: 70 }], ['attack', 'ATTACK', {}]];
    for (const [id, can] of Object.entries(s.legalActions?.[this.id] ?? {}))
      for (const [what, type, extra] of moves)
        if (can.includes(what) && !this.tried.has(this.turns + what + id)) {
          this.tried.add(this.turns + what + id);
          return void this.send(type, { instanceId: id, ...extra });
        }
    this.send('END_TURN');
  }
  async until(f, ms, what) {
    const t = Date.now();
    while (!f(this.state)) {
      if (Date.now() - t > ms) throw new Error(`${this.name}: no llega a ${what} (${this.state?.status}; ${this.errors.slice(-2)})`);
      await sleep(50);
    }
  }
}
