// What is rehearsed: with one server and then with the game apart. Each scenario has its own players, so they run at once.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Player, db, machine, sleep, tally } from './jugador.mjs';

let good = 0;
let bad = 0;
const started = Date.now();
function ok(condition, what, ...more) {
  condition ? good++ : bad++;
  console.log(condition ? '  ok ' : '  MAL', what, ...more.map((x) => (condition ? String(x).slice(0, 60) : x)));
}
const inPlay = (s) => s?.status === 'IN_PROGRESS';
const over = (s) => ['POST_GAME', 'FINISHED'].includes(s?.status);
const up = async () => (await fetch(process.env.URL + '/api/simulator/health').catch(() => ({}))).status === 200;
async function waitUntil(f, ms) {
  const t = Date.now();
  while (!(await f())) {
    if (Date.now() - t > ms) return null;
    await sleep(300);
  }
  return ((Date.now() - t) / 1000).toFixed(1) + ' s';
}
if (!(await waitUntil(up, 120e3))) throw new Error('el servidor no arrancó');
const deckList = (await new Player(0).api('GET', '/api/drive/decklists?publicDecks=true')).j;
const deck = (name) => deckList.find((d) => d.deckName === name).id;
const [ST1, ST2, ST3] = [deck('ST1'), deck('ST2'), deck('ST3')];
const gained = (a, b, k) => a.map((x, i) => b[i][k] - x[k]).join();
async function queued(p, q) {
  for (const x of [p, q]) await x.game('POST', '/api/simulator/queue', { username: x.name });
  let id;
  await waitUntil(async () => (id = (await p.api('GET', '/api/simulator/queue')).j.roomId), 30e3);
  return id;
}
const roomOf = async (p, kind = '') => (await p.game('POST', '/api/simulator/rooms' + kind)).j.roomId;

const scenarios = {
  async bot(p) {
    const a = await tally([p]);
    p.maxTurns = 2;
    await p.enter(await roomOf(p, '?bot=true&ranked=true'), ST1);
    await p.until(over, 60e3, 'el final');
    await p.leave();
    await sleep(1500);
    const b = await tally([p]);
    ok(['partidas', 'jugadas', 'rango', 'fin'].every((k) => gained(a, b, k) === '1'), 'bot ranked: historial, progreso y rango una vez');
    ok(JSON.stringify(b[0].misiones) !== JSON.stringify(a[0].misiones), 'bot ranked: suma misiones', JSON.stringify(b[0].misiones));
  },
  async reconexion(p, q) {
    const a = await tally([p, q]);
    const room = await roomOf(p);
    await p.enter(room, ST1, { hold: true });
    await q.enter(room, ST2, { hold: true });
    await Promise.all([p.until(inPlay, 20e3, 'jugar'), q.until(inPlay, 20e3, 'jugar')]);
    const hidden = (s, id) => s.players[id].hand.length > 0 && s.players[id].hand.every((c) => !c.cardName);
    ok(hidden(p.state, q.id) && hidden(q.state, p.id), 'dos jugadores: ninguno recibe la mano del rival');
    await q.drop();
    await p.until((s) => s.players[q.id]?.connected === false, 8e3, 'ver la desconexión');
    await sleep(3000);
    q.state = null;
    await q.enter(room, ST2, { auto: false });
    await p.until((s) => s.players[q.id]?.connected, 8e3, 'ver el regreso');
    await q.until(inPlay, 5e3, 'seguir la partida');
    ok(true, 'reconexión: vuelve a los 3 s y la partida sigue');
    p.goOn();
    q.goOn();
    await Promise.all([p.until(over, 60e3, 'el final'), q.until(over, 60e3, 'el final')]);
    ok(p.state.winnerId && p.state.winnerId === q.state.winnerId, 'dos jugadores: los dos ven el mismo final', p.state.endReason);
    await Promise.all([p.leave(), q.leave()]);
    await sleep(1500);
    const b = await tally([p, q]);
    ok(['partidas', 'jugadas', 'inicio', 'fin'].every((k) => gained(a, b, k) === '1,1') && gained(a, b, 'rango') === '0,0', 'amistosa: registrada una vez, sin mover el rango', JSON.stringify(b));
  },
  async ranked(p, q) {
    const a = await tally([p, q]);
    const room = await queued(p, q);
    await p.enter(room, ST1);
    await q.enter(room, ST2);
    await Promise.all([p.until(over, 60e3, 'el final'), q.until(over, 60e3, 'el final')]);
    await Promise.all([p.leave(), q.leave()]);
    await sleep(1500);
    const b = await tally([p, q]);
    ok(['partidas', 'jugadas', 'rango'].every((k) => gained(a, b, k) === '1,1') && gained(a, b, 'ganadas').split(',').sort().join() === '0,1', 'cola ranked: historial, progreso y rango una vez; gana uno', JSON.stringify(b));
    // And its replay
    const m = await db(`const m=db.matches.find({playerIds:'${p.id}'}).sort({_id:-1}).limit(1).toArray()[0];return {id:m._id.toString(),w:m.winnerId}`);
    const r = await p.game('POST', `/api/simulator/matches/${m.id}/replay`);
    p.state = null;
    await p.enter(r.j.roomId, null, { auto: false });
    await p.until((s) => s?.replay, 8e3, 'ver la repetición');
    const last = p.state.timelineSize - 1;
    p.send('TIME_STEP', { to: last });
    await p.until((s) => s.timelineAt === last, 20e3, 'el final de la repetición');
    ok(r.j.sameRules && p.state.winnerId === m.w, `repetición: ${last} pasos y el mismo ganador`);
    await p.leave();
    await sleep(1000);
    ok(gained(b, await tally([p, q]), 'partidas') === '0,0', 'repetición: verla no agrega partidas');
  },
  async sinConexion(p) {
    const a = await tally([p]);
    const game = await recorded(p);
    const first = await p.game('POST', '/api/simulator/offline-games', { games: [game] });
    await p.api('POST', '/api/simulator/offline-games', { games: [game] });
    await sleep(1500);
    const b = await tally([p]);
    ok(first.j.results?.[0]?.status === 'accepted' && gained(a, b, 'sinConexion') === '1' && gained(a, b, 'jugadas') === '1', 'sin conexión: aceptada, y enviada dos veces cuenta una', first.j.results?.[0]?.reason ?? '');
  },
};

/** The site's cards (front.conf), published as the workflow does: all of them, or without one of ST3. */
const vendor = (name) => readFileSync(join(process.env.WEB, 'vendor/eras-engine', name), 'utf8');
const { versionOf } = await import(pathToFileURL(join(process.env.SERVER, 'card-data/card-data.mjs')).href);
const allCards = JSON.parse(vendor('card-bundle.json'));
const nameIn = (f) => JSON.parse(f.text).name.toLowerCase();
// Its metadata, by the deck's own list (the web's offline decks are others)
const ofST3 = await db(`const d=db.deck_lists.findOne({_id:{$in:['${ST3}',ObjectId('${ST3}')]}});return db.drive_cards.find({_id:{$in:d.cards}}).toArray().flatMap(c=>db.cards.find({edition:c.edition,cardName:c.name,starter:{$ne:true},'effects.0':{$exists:true}}).toArray()).map(m=>({id:String(m._id),cardName:m.cardName}))`);
const removed = ofST3.find((c) => allCards.files.some((f) => nameIn(f) === c.cardName.toLowerCase()));
if (!removed) throw new Error('ST3 no tiene una carta programada que quitar');
let current = null;
function publish(whole) {
  const files = allCards.files.filter((f) => whole || nameIn(f) !== removed.cardName.toLowerCase());
  const bundle = JSON.stringify({ ...allCards, files });
  current = versionOf(bundle, JSON.parse(vendor('engine-info.json')).engine, 'ensayo', current);
  const put = (name, input) => execFileSync('docker', ['exec', '-i', 'eras-ensayo-front', 'sh', '-c', `cat > /usr/share/nginx/html/card-data/${name}`], { input });
  put(current.file, bundle);
  put(`${current.number}.version.json`, JSON.stringify(current));
  put('current.json', JSON.stringify(current));
}
const refused = (p) => p.errors.some((e) => /programad/i.test(e));

/** One server: a card of ST3 is taken away with a game of that deck in play. */
async function published(p) {
  const a = await tally([p]);
  await p.enter(await roomOf(p, '?bot=true'), ST3, { hold: true });
  await p.until(inPlay, 20e3, 'jugar');
  publish(false);
  const missing = async () => removed.id in (await p.api('GET', '/api/simulator/unprogrammed')).j;
  if (await missing()) throw new Error(removed.cardName + ' ya estaba sin programar');
  const t = await waitUntil(missing, 90e3);
  ok(t && inPlay(p.state), 'cartas publicadas: el servidor las toma sin reiniciarse y la partida sigue', t ?? '');
  p.goOn();
  await p.until(over, 60e3, 'el final');
  await p.leave();
  await sleep(1500);
  ok(gained(a, await tally([p]), 'partidas') === '1', 'cartas publicadas: la partida abierta termina con las suyas y se registra');
  p.errors = [];
  p.state = null;
  await p.enter(await roomOf(p, '?bot=true'), ST3, { hold: true });
  ok(await waitUntil(() => refused(p), 8e3), 'cartas publicadas: una sala nueva ya usa las nuevas', p.errors.join());
  await p.leave();
}

/** The game apart: back to the earlier cards, with the pre-room open. */
async function backAgain(p) {
  p.errors = [];
  p.state = null;
  await p.enter(await roomOf(p, '?bot=true'), ST3, { hold: true });
  ok(await waitUntil(() => refused(p), 8e3), 'vuelta atrás: al encender, el juego tomó las publicadas', p.errors.join());
  publish(true);
  const t = await waitUntil(async () => {
    p.send('SET_DECK', { deckId: ST3 });
    await sleep(2000);
    return p.state?.status !== 'WAITING';
  }, 90e3);
  ok(t, 'vuelta atrás: entra sin reiniciar y la sala abierta la usa', t ?? p.errors.at(-1));
  const report = await db(`return db.engine_reports.findOne({_id:'unprogrammed'}).cards.map(c=>c.id)`);
  ok(!report.includes(removed.id), 'vuelta atrás: «Sin programar» al día');
  await p.leave();
}

/** A game of a few moves against the bot, recorded with the engine the web carries (a second; a saved one would expire with each engine). */
async function recorded(p) {
  const dir = join(process.env.WEB, 'vendor/eras-engine');
  const asset = (n) => readFileSync(join(dir, n), 'utf8');
  const { EngineApi, LocalMatch } = await import(pathToFileURL(join(dir, JSON.parse(asset('package.json')).exports['.'].import)).href);
  const engine = EngineApi.getInstance();
  engine.installCards(asset('card-bundle.json'));
  engine.installBotResources(asset('bot-resources.json'));
  const decks = JSON.parse(asset('starter-decks.json')).decks;
  const seed = String(Date.now());
  const match = new LocalMatch(JSON.stringify({ seed, userId: p.id, decks, botLevel: 'easy' }));
  const actions = [];
  let s;
  const take = (updates) => updates.forEach((t) => ((u) => u.error || (s = u))(JSON.parse(t)));
  const send = (type, payload = {}) => {
    const step = { body: JSON.stringify({ type, payload }), botMoves: 0 };
    actions.push(step);
    take(match.send(step.body));
    for (let x = match.step(); x !== null; x = match.step()) {
      step.botMoves++;
      take(x);
    }
  };
  const startedAt = Date.now() - 60e3;
  send('JOIN_ROOM', { deckId: null, username: p.name });
  send('SET_DECK', { deckId: 'deck-st1' });
  send('SET_READY', { ready: true });
  for (let i = 0; i < 40 && s.status !== 'POST_GAME'; i++) {
    if (s.status === 'MULLIGAN') send('CONFIRM_MULLIGAN', { toBottom: [] });
    else if (s.prompt?.playerId === p.id) send('RESOLVE_PROMPT', { promptId: s.prompt.id, chosen: s.prompt.validIds.slice(0, s.prompt.min), order: [] });
    else send(i > 6 ? 'SURRENDER' : 'END_TURN');
  }
  const { winnerId, endReason, turns, digest, gamesEnded: gameNumber } = JSON.parse(match.result());
  const own = readFileSync(join(process.env.WEB, 'src/app/data-access/simulator/engine-build.ts'), 'utf8');
  return {
    id: randomUUID(), seed, botLevel: 'easy', startedAt, endedAt: Date.now(), actions,
    engineBuild: JSON.parse(asset('BUILD.json')).commit,
    cards: { number: +/CARDS_NUMBER = (\d+)/.exec(own)[1], id: /CARDS_ID = '(\w+)'/.exec(own)[1] },
    decks: { 'deck-st1': decks['deck-st1'].metadata.flatMap((c) => Array(c.starter ? 1 : 3).fill(c.id)) },
    result: { gameNumber, winnerId, endReason, turns, digest },
  };
}

const step = (what) => console.log(`— ${what} (${((Date.now() - started) / 1000).toFixed(0)} s)`);
const attempt = (name, f) => f().catch((e) => ok(false, name + ':', e.message));

async function games(cards) {
  const P = [0, 1, 2, 3, 4, 5].map((i) => new Player(i));
  await Promise.all([
    attempt('bot', () => scenarios.bot(P[0])),
    attempt('dos jugadores', () => scenarios.reconexion(P[1], P[2])),
    attempt('ranked', () => scenarios.ranked(P[3], P[4])),
    attempt('sin conexión', () => scenarios.sinConexion(P[5])),
    attempt('cartas publicadas', () => cards(new Player(10))),
  ]);
}

/** A deploy with three rooms in play: two players of the queue; one against the bot, ranked; one whose rival has dropped. */
async function cut(deploy) {
  // These four play nothing else: at the very end nothing may be recorded of them
  const [p, q, b, r] = [6, 7, 8, 9].map((i) => new Player(i));
  const hold = { hold: true };
  const room = await queued(p, q);
  await p.enter(room, ST1, hold);
  await q.enter(room, ST2, hold);
  await b.enter(await roomOf(b, '?bot=true&ranked=true'), ST1, hold);
  const pair = await roomOf(r, '?ranked=true');
  const gone = new Player(5); // not one of the four: its other games do count
  await r.enter(pair, ST1, hold);
  await gone.enter(pair, ST2, hold);
  await Promise.all([p, q, b, r].map((x) => x.until(inPlay, 20e3, 'jugar')));
  await gone.drop();
  await r.until((s) => s.players[gone.id]?.connected === false, 8e3, 'ver la desconexión');
  const before = await tally([gone]);
  const t = Date.now();
  let offAt;
  const run = machine(deploy);
  const back = waitUntil(async () => ((await up()) ? !!offAt : ((offAt ??= Date.now()), false)), 90e3);
  const out = await run;
  await back;
  ok(out.endsWith('healthy'), 'corte: desplegado', ((Date.now() - t) / 1000).toFixed(0) + ' s, sin salas ' + ((Date.now() - offAt) / 1000).toFixed(0) + ' s');
  ok([p, q, b, r].every((x) => x.maintenance && !over(x.state)), 'corte: aviso a los dos de la cola, al del bot y al del rival caído');
  ok(!!(await roomOf(b)), 'corte: después se puede abrir una sala');
  ok(JSON.stringify(before) === JSON.stringify(await tally([gone])), 'corte: el que se había caído no abandona');
}

step('un solo servidor');
await games(published);
step('un solo servidor: corte por mantenimiento');
await attempt('corte', () => cut('eras-deploy prod drive-manager eras-ensayo:2'));
step('el juego aparte');
ok((await machine('eras-deploy prod game eras-ensayo:2')).endsWith('healthy'), 'separado');
await waitUntil(up, 60e3);
await games(backAgain);
step('el juego aparte: corte por mantenimiento');
await attempt('corte', () => cut('eras-deploy prod game eras-ensayo:3'));
step('nadie en la web (límite de 20 s en vez de 15 min)');
const off = await waitUntil(async () => !(await up()), 90e3);
ok(off, 'el juego se apaga solo', off ?? '');
await sleep(6000);
ok(!(await up()), 'los sondeos no lo encienden');
await new Player(0).api('GET', '/api/drive/missions/me');
const on = await waitUntil(up, 60e3);
ok(on, 'entrar a la web lo enciende sin pedir sala', on ?? '');
step('volver a un solo servidor');
ok((await machine('eras-deploy prod game none')).endsWith('healthy'), 'juntado');
await waitUntil(up, 60e3);
ok((await new Player(0).game('POST', '/api/simulator/rooms')).s === 200, 'se puede abrir una sala');
const cutOnes = await tally([6, 7, 8, 9].map((i) => new Player(i)));
ok(cutOnes.every((x) => x.inicio === 2 && !x.partidas && !x.rango && !x.jugadas && !x.ganadas && !x.fin), 'las partidas cortadas (dos por jugador) no dejaron historial, progreso ni rango');
const errors = await machine('for c in $(docker ps -aq); do docker logs $c 2>&1; done | grep -c " ERROR " || true');
ok(errors === '0', 'registros del servidor sin errores', errors);
step(`${good} bien, ${bad} mal`);
process.exit(bad ? 1 : 0);
