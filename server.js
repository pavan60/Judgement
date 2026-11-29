const http = require('node:http');
const { randomUUID } = require('node:crypto');
const rooms = new Map();
const suits = ['S', 'H', 'D', 'C'];
const trumpOrder = ['S', 'H', 'D', 'C'];
const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const value = card => ranks.indexOf(card.rank);
const clean = value => String(value || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 28);
const player = (game, id) => game.players.find(item => item.id === id);
const deck = () => suits.flatMap(suit => ranks.map(rank => ({ id: randomUUID(), suit, rank }))).sort(() => Math.random() - .5);
const handSizes = (count, startingCards) => Array.from({ length: startingCards }, (_, index) => startingCards - index);
const next = (game, index) => (index + 1) % game.players.length;
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function audit(req, body, status) { console.log(JSON.stringify({ event: 'game_request', at: new Date().toISOString(), status, method: req.method, path: req.url, clientIp: clientIp(req), origin: req.headers.origin || '', userAgent: req.headers['user-agent'] || '', requestId: req.headers['rndr-id'] || req.headers['cf-ray'] || '', room: clean(body.room), type: body.type || '', action: body.action || '' })); }
function respond(res, status, data) { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' }); res.end(JSON.stringify(data)); }
function fail(error, status = 400) { return [status, { error }]; }
function active(game) { return game.phase === 'bidding' || game.phase === 'playing' || game.phase === 'trick-result' || game.phase === 'round-score'; }
function clearChat(game) { game.chat = []; }
function expireRooms() { const now = Date.now(); for (const [id, game] of rooms) if (game.players.every(item => now - item.lastSeen > 90000)) rooms.delete(id); }
function startRound(game) {
  const cards = deck(); const handSize = game.rounds[game.round];
  game.players.forEach(item => { item.hand = cards.splice(0, handSize); item.bid = null; item.tricks = 0; item.roundWinnerCard = null; });
  game.roundWinners = []; game.trump = trumpOrder[game.round % trumpOrder.length]; game.trick = []; game.leadSuit = null; game.phase = 'bidding'; game.bidder = next(game, game.dealer); game.message = `${game.players[game.bidder].name} starts bidding.`;
}
function startGame(game) { game.started = true; game.rounds = handSizes(game.players.length, game.startingCards); game.round = 0; game.dealer = 0; game.history = []; game.gameWinners = []; clearChat(game); game.players.forEach(item => { item.score = 0; item.hand = []; item.bid = null; item.tricks = 0; }); startRound(game); }
function winner(game) { const trump = game.trick.filter(entry => entry.card.suit === game.trump); const candidates = trump.length ? trump : game.trick.filter(entry => entry.card.suit === game.leadSuit); return candidates.reduce((best, entry) => value(entry.card) > value(best.card) ? entry : best).player; }
function finishRound(game) {
  game.players.forEach(item => { const points = item.bid === item.tricks ? (item.bid === 0 ? 5 : 10 + item.bid) : 0; item.score += points; item.roundPoints = points; });
  const bestPoints = Math.max(...game.players.map(item => item.roundPoints));
  game.roundWinners = bestPoints > 0 ? game.players.filter(item => item.roundPoints === bestPoints).map(item => item.id) : [];
  game.history.push({ handSize: game.rounds[game.round], players: game.players.map(item => ({ id: item.id, bid: item.bid, tricks: item.tricks, points: item.roundPoints, score: item.score })) });
  game.phase = 'round-score'; game.message = game.roundWinners.length ? `${game.roundWinners.map(id => player(game, id).name).join(' and ')} won the round.` : 'Round scored. No player earned points this round.';
}
function resolveTrick(game) {
  if (game.phase !== 'trick-result') return;
  game.trick = []; game.leadSuit = null;
  if (!game.players[0].hand.length) return finishRound(game);
  startTrick(game);
}
function holdCompletedTrick(game) {
  const win = winner(game); const winningCard = game.trick.find(entry => entry.player === win).card; const winningPlayer = player(game, win); winningPlayer.tricks += 1; winningPlayer.roundWinnerCard = winningCard;
  game.turn = game.players.findIndex(item => item.id === win);
  game.phase = 'trick-result';
  game.message = `${player(game, win).name} won the trick. Cards remain visible for 3 seconds.`;
  const resolution = randomUUID(); game.trickResolution = resolution;
  setTimeout(() => { if (game.trickResolution === resolution) resolveTrick(game); }, 3000);
}
function startTrick(game) {
  if (!game.players[0].hand.length) return finishRound(game);
  game.phase = 'playing';
  game.message = `${game.players[game.turn].name} leads the next trick.`;
  if (game.players[0].hand.length !== 1) return;
  for (let offset = 0; offset < game.players.length; offset += 1) {
    const item = game.players[(game.turn + offset) % game.players.length];
    const card = item.hand.pop();
    game.trick.push({ player: item.id, card });
    if (!game.leadSuit) game.leadSuit = card.suit;
  }
  holdCompletedTrick(game);
}
function advanceRound(game) { if (game.round === game.rounds.length - 1) { const highScore = Math.max(...game.players.map(item => item.score)); game.gameWinners = game.players.filter(item => item.score === highScore).map(item => item.id); game.phase = 'finished'; game.message = `${game.gameWinners.map(id => player(game, id).name).join(' and ')} ${game.gameWinners.length === 1 ? 'wins' : 'share'} the game with ${highScore} points.`; clearChat(game); return; } game.round += 1; game.dealer = next(game, game.dealer); startRound(game); }
function view(game, viewer) {
  const me = player(game, viewer); const poke = game.pokes?.[viewer]; const activePoke = poke && Date.now() - poke.at < 30000 ? { id: poke.id, from: poke.from } : null; return { game: { room: game.room, seats: game.seats, host: game.host, started: game.started, phase: game.phase, round: game.round, roundCount: game.rounds?.length || 0, handSize: game.rounds?.[game.round] || 0, dealer: game.players[game.dealer]?.id, bidder: game.players[game.bidder]?.id, turn: game.turn === undefined ? null : game.players[game.turn]?.id, trump: game.trump, trick: game.trick || [], leadSuit: game.leadSuit, message: game.message, poke: activePoke, chat: game.phase === 'finished' ? [] : (game.chat || []), history: game.history || [], players: game.players.map(item => ({ id: item.id, name: item.name, score: item.score, bid: item.bid, tricks: item.tricks, roundPoints: item.roundPoints || 0, roundWinner: (game.roundWinners || []).includes(item.id), gameWinner: (game.gameWinners || []).includes(item.id), roundWinnerCard: item.roundWinnerCard, idle: game.started && game.phase !== 'finished' && Date.now() - (item.lastAction || item.lastSeen) > 45000, handCount: item.hand.length, hand: item.id === viewer ? item.hand : [] })) } }; }
function request(body) {
  expireRooms(); const room = clean(body.room); const session = String(body.session || ''); const name = String(body.name || '').trim().slice(0, 18); if (!room || !session || !name) return fail('Room name, player name, and session are required.');
  let game = rooms.get(room);
  if (body.type === 'create') { if (game) return fail('That room name is already in use.', 409); const seats = Math.max(3, Math.min(7, Number(body.seats) || 4)); const maxCards = Math.floor(52 / seats); const startingCards = Math.max(1, Math.min(maxCards, Number(body.startingCards) || maxCards)); const now = Date.now(); game = { room, seats, startingCards, host: session, players: [{ id: session, name, score: 0, hand: [], bid: null, tricks: 0, lastSeen: now, lastAction: now }], started: false, phase: 'lobby', chat: [], history: [], pokes: {}, message: `${name} created the room.` }; rooms.set(room, game); return [200, view(game, session)]; }
  if (!game) return fail('Room not found. It may have expired.', 404); let me = player(game, session);
  if (body.type === 'join') { if (!me) { if (game.started || game.players.length >= game.seats) return fail('This room cannot accept more players.', 409); if (game.players.some(item => item.name.toLowerCase() === name.toLowerCase())) return fail('Choose a unique player name.', 409); const now = Date.now(); me = { id: session, name, score: 0, hand: [], bid: null, tricks: 0, lastSeen: now, lastAction: now }; game.players.push(me); game.message = `${name} joined the room.`; } me.lastSeen = Date.now(); return [200, view(game, session)]; }
  if (!me) return fail('Join the room before playing.', 403); me.lastSeen = Date.now(); if (body.type === 'state') return [200, view(game, session)];
  if (body.type === 'chat') { if (!active(game)) return fail('Chat is available only while a round is active.', 409); const text = String(body.message || '').trim().slice(0, 240); const voice = String(body.voice || ''); const voiceMatch = voice.match(/^data:audio\/(?:webm|ogg|mp4)(?:;codecs=[a-z0-9-]+)?;base64,([a-z0-9+/=]+)$/i); if (!text && !voiceMatch) return fail('Write a message or record a voice note.', 409); if (voiceMatch && voiceMatch[1].length > 400000) return fail('Voice messages must be 30 seconds or shorter.', 413); me.lastAction = Date.now(); game.chat.push({ id: randomUUID(), name: me.name, ...(voiceMatch ? { type: 'voice', audio: voice } : { type: 'text', text }) }); if (game.chat.length > 50) game.chat.shift(); return [200, view(game, session)]; }
  if (body.action === 'start') { if (session !== game.host || game.players.length !== game.seats) return fail('The host can start once every seat is filled.', 409); me.lastAction = Date.now(); startGame(game); return [200, view(game, session)]; }
  if (body.action === 'new-game') { if (session !== game.host || game.phase !== 'finished') return fail('Only the host can start a new game after final scores.', 409); me.lastAction = Date.now(); startGame(game); return [200, view(game, session)]; }
  if (body.action === 'poke') { const target = player(game, String(body.target || '')); if (session !== game.host || !target || target.id === session) return fail('Only the room creator can poke another player.', 409); game.pokes ||= {}; game.pokes[target.id] = { id: randomUUID(), from: me.name, at: Date.now() }; return [200, view(game, session)]; }
  if (!game.started || game.phase === 'finished') return fail('The game is not active.', 409);
  if (body.action === 'next-round') { if (session !== game.host || game.phase !== 'round-score') return fail('Only the host can start the next round.', 409); me.lastAction = Date.now(); advanceRound(game); return [200, view(game, session)]; }
  if (body.action === 'bid') { if (game.phase !== 'bidding' || game.players[game.bidder].id !== session) return fail('It is not your bidding turn.', 409); const bid = Number(body.bid); if (!Number.isInteger(bid) || bid < 0 || bid > game.rounds[game.round]) return fail('Choose a valid bid.'); const isDealer = game.bidder === game.dealer; const bidTotal = game.players.reduce((total, item) => total + (item.bid ?? 0), 0); if (isDealer && bidTotal + bid === game.rounds[game.round]) return fail('The dealer cannot make total bids equal the tricks this round.'); me.lastAction = Date.now(); me.bid = bid; if (game.bidder === game.dealer) { game.turn = next(game, game.dealer); startTrick(game); } else { game.bidder = next(game, game.bidder); game.message = `${game.players[game.bidder].name}'s bid.`; } return [200, view(game, session)]; }
  if (body.action === 'play') { if (game.phase !== 'playing' || game.players[game.turn].id !== session) return fail('It is not your turn to play.', 409); const index = me.hand.findIndex(card => card.id === body.cardId); if (index < 0) return fail('That card is no longer in your hand.', 409); const card = me.hand[index]; if (game.leadSuit && card.suit !== game.leadSuit && me.hand.some(item => item.suit === game.leadSuit)) return fail('You must follow the led suit when possible.'); me.lastAction = Date.now(); me.hand.splice(index, 1); game.trick.push({ player: session, card }); if (!game.leadSuit) game.leadSuit = card.suit; if (game.trick.length === game.players.length) holdCompletedTrick(game); else { game.turn = next(game, game.turn); game.message = `${game.players[game.turn].name}'s turn.`; } return [200, view(game, session)]; }
  return fail('That action is not available now.');
}
http.createServer((req, res) => { if (req.method === 'OPTIONS') return respond(res, 204, {}); if (req.method === 'GET' && req.url === '/health') return respond(res, 200, { ok: true, rooms: rooms.size }); if (req.method !== 'POST' || req.url !== '/api/room') return respond(res, 404, { error: 'Not found.' }); let raw = ''; req.on('data', chunk => raw += chunk); req.on('end', () => { let body = {}; try { body = JSON.parse(raw || '{}'); const [status, data] = request(body); audit(req, body, status); respond(res, status, data); } catch { audit(req, body, 500); respond(res, 500, { error: 'The server could not process that move.' }); } }); }).listen(process.env.PORT || 3000, () => console.log('Judgment server running'));
