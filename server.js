const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, '../public')));

// Game state store
const games = new Map();
const waitingPlayers = [];

function generateId() {
  return Math.random().toString(36).substr(2, 9);
}

wss.on('connection', (ws) => {
  const playerId = generateId();
  ws.playerId = playerId;
  console.log(`Player connected: ${playerId}`);

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data);
      handleMessage(ws, msg);
    } catch (e) {
      console.error('Error parsing message:', e);
    }
  });

  ws.on('close', () => {
    console.log(`Player disconnected: ${playerId}`);
    // Remove from waiting list
    const idx = waitingPlayers.findIndex(p => p.playerId === playerId);
    if (idx !== -1) waitingPlayers.splice(idx, 1);

    // Handle game disconnect
    for (const [gameId, game] of games.entries()) {
      if (game.players[0]?.id === playerId || game.players[1]?.id === playerId) {
        const other = game.players.find(p => p.id !== playerId);
        if (other?.ws?.readyState === WebSocket.OPEN) {
          other.ws.send(JSON.stringify({ type: 'OPPONENT_DISCONNECTED' }));
        }
        games.delete(gameId);
        break;
      }
    }
  });

  // Send player their ID
  ws.send(JSON.stringify({ type: 'CONNECTED', playerId }));
});

function handleMessage(ws, msg) {
  switch (msg.type) {
    case 'JOIN_QUEUE':
      joinQueue(ws, msg);
      break;
    case 'SELECT_TEAM':
      selectTeam(ws, msg);
      break;
    case 'PLAY_CARD':
      playCard(ws, msg);
      break;
    case 'END_TURN':
      endTurn(ws, msg);
      break;
    case 'SINGLE_PLAYER':
      startSinglePlayer(ws, msg);
      break;
  }
}

function joinQueue(ws, msg) {
  if (waitingPlayers.length > 0) {
    const opponent = waitingPlayers.shift();
    const gameId = generateId();
    startGame(gameId, opponent, { ws, playerId: ws.playerId, name: msg.name });
  } else {
    waitingPlayers.push({ ws, playerId: ws.playerId, name: msg.name });
    ws.send(JSON.stringify({ type: 'WAITING' }));
  }
}

function startSinglePlayer(ws, msg) {
  const gameId = generateId();
  const aiPlayer = { ws: null, playerId: 'AI', name: 'AI Trainer', isAI: true };
  startGame(gameId, { ws, playerId: ws.playerId, name: msg.name }, aiPlayer);
}

function startGame(gameId, player1, player2) {
  const game = {
    id: gameId,
    players: [
      { id: player1.playerId, name: player1.name, ws: player1.ws, isAI: false },
      { id: player2.playerId, name: player2.name, ws: player2.ws, isAI: player2.isAI || false }
    ],
    state: 'TEAM_SELECT',
    currentTurn: 0,
    round: 1
  };
  games.set(gameId, game);

  game.players.forEach((p, idx) => {
    if (p.ws) {
      p.ws.gameId = gameId;
      p.ws.playerIndex = idx;
      p.ws.send(JSON.stringify({
        type: 'GAME_START',
        gameId,
        playerIndex: idx,
        opponentName: game.players[1 - idx].name,
        state: 'TEAM_SELECT'
      }));
    }
  });

  // AI auto-selects team
  if (player2.isAI) {
    setTimeout(() => aiSelectTeam(gameId), 500);
  }
}

function selectTeam(ws, msg) {
  const game = games.get(ws.gameId);
  if (!game) return;

  const player = game.players[ws.playerIndex];
  player.team = buildTeam(msg.creatureIds);
  player.hand = [];
  player.energy = 3;
  player.maxEnergy = 10;
  player.teamReady = true;

  // Check if both ready
  const bothReady = game.players.every(p => p.teamReady || p.isAI);
  if (bothReady) {
    // AI selects team if needed
    const ai = game.players.find(p => p.isAI);
    if (ai && !ai.teamReady) {
      ai.team = buildTeam([0, 1, 2]);
      ai.hand = [];
      ai.energy = 3;
      ai.maxEnergy = 10;
      ai.teamReady = true;
    }
    beginBattle(game);
  }
}

function aiSelectTeam(gameId) {
  const game = games.get(gameId);
  if (!game) return;
  const ai = game.players.find(p => p.isAI);
  if (ai) {
    ai.team = buildTeam([3, 4, 5]);
    ai.hand = [];
    ai.energy = 3;
    ai.maxEnergy = 10;
    ai.teamReady = true;

    // Check if human is also ready
    const human = game.players.find(p => !p.isAI);
    if (human && human.teamReady) {
      beginBattle(game);
    }
  }
}

function buildTeam(ids) {
  return ids.map(id => {
    const template = CREATURES[id % CREATURES.length];
    return {
      ...JSON.parse(JSON.stringify(template)),
      id: generateId(),
      currentHp: template.maxHp,
      shield: 0,
      statusEffects: [],
      cards: template.cards.map(c => ({ ...c, id: generateId() }))
    };
  });
}

function beginBattle(game) {
  game.state = 'BATTLE';
  game.currentTurn = 0;

  game.players.forEach(p => {
    p.hand = drawCards(p, 3);
  });

  broadcastGameState(game, 'BATTLE_START');

  if (game.players[0].isAI) {
    setTimeout(() => doAITurn(game), 1500);
  }
}

function drawCards(player, count) {
  const allCards = [];
  player.team.forEach(creature => {
    if (creature.currentHp > 0) {
      creature.cards.forEach(card => allCards.push({ ...card, creatureId: creature.id }));
    }
  });

  const drawn = [];
  for (let i = 0; i < count && allCards.length > 0; i++) {
    const idx = Math.floor(Math.random() * allCards.length);
    drawn.push(allCards[idx]);
    allCards.splice(idx, 1);
  }
  return [...(player.hand || []), ...drawn].slice(0, 8);
}

function playCard(ws, msg) {
  const game = games.get(ws.gameId);
  if (!game || game.state !== 'BATTLE') return;
  if (game.currentTurn !== ws.playerIndex) return;

  const player = game.players[ws.playerIndex];
  const opponent = game.players[1 - ws.playerIndex];

  const cardIdx = player.hand.findIndex(c => c.id === msg.cardId);
  if (cardIdx === -1) return;

  const card = player.hand[cardIdx];
  if (player.energy < card.cost) {
    ws.send(JSON.stringify({ type: 'ERROR', message: 'Not enough energy!' }));
    return;
  }

  // Find source creature
  const sourceCreature = player.team.find(c => c.id === card.creatureId);
  if (!sourceCreature || sourceCreature.currentHp <= 0) return;

  // Find target creature
  let targetCreature = opponent.team.find(c => c.id === msg.targetId && c.currentHp > 0);
  if (!targetCreature) {
    targetCreature = opponent.team.find(c => c.currentHp > 0);
  }

  if (!targetCreature && card.type !== 'buff') return;

  // Apply card effect
  player.energy -= card.cost;
  player.hand.splice(cardIdx, 1);

  const result = applyCard(card, sourceCreature, targetCreature, player, opponent);

  game.lastAction = {
    type: 'CARD_PLAYED',
    playerIndex: ws.playerIndex,
    card,
    result
  };

  checkDeaths(game);
  const winner = checkWinner(game);
  if (winner !== null) {
    endGame(game, winner);
    return;
  }

  broadcastGameState(game, 'CARD_PLAYED');
}

function applyCard(card, source, target, playerState, opponentState) {
  const result = { damage: 0, heal: 0, shield: 0, effects: [] };

  switch (card.type) {
    case 'attack': {
      let dmg = card.power + (source.atk || 0);
      if (target.shield > 0) {
        const blocked = Math.min(target.shield, dmg);
        target.shield -= blocked;
        dmg -= blocked;
      }
      target.currentHp = Math.max(0, target.currentHp - dmg);
      result.damage = dmg;
      break;
    }
    case 'heal': {
      const healAmt = card.power;
      source.currentHp = Math.min(source.maxHp, source.currentHp + healAmt);
      result.heal = healAmt;
      break;
    }
    case 'shield': {
      source.shield = (source.shield || 0) + card.power;
      result.shield = card.power;
      break;
    }
    case 'buff': {
      source.atk = (source.atk || 0) + (card.atkBoost || 0);
      result.effects.push('ATK UP');
      break;
    }
    case 'aoe': {
      opponentState.team.forEach(c => {
        if (c.currentHp > 0) {
          const d = Math.max(0, card.power - (c.shield || 0));
          c.shield = Math.max(0, c.shield - card.power);
          c.currentHp = Math.max(0, c.currentHp - d);
          result.damage += d;
        }
      });
      break;
    }
  }

  return result;
}

function endTurn(ws, msg) {
  const game = games.get(ws.gameId);
  if (!game || game.state !== 'BATTLE') return;
  if (game.currentTurn !== ws.playerIndex) return;

  switchTurn(game);
}

function switchTurn(game) {
  game.currentTurn = 1 - game.currentTurn;

  const currentPlayer = game.players[game.currentTurn];
  currentPlayer.energy = Math.min(currentPlayer.maxEnergy, (currentPlayer.energy || 0) + 3);
  currentPlayer.hand = drawCards(currentPlayer, 3);

  if (game.currentTurn === 0) game.round++;

  broadcastGameState(game, 'TURN_CHANGE');

  if (currentPlayer.isAI) {
    setTimeout(() => doAITurn(game), 1500);
  }
}

function doAITurn(game) {
  if (!game || game.state !== 'BATTLE') return;

  const ai = game.players.find(p => p.isAI);
  const human = game.players.find(p => !p.isAI);
  const aiIndex = game.players.indexOf(ai);

  if (game.currentTurn !== aiIndex) return;

  // AI plays cards greedily
  let played = true;
  while (played && ai.energy > 0) {
    played = false;
    const affordable = ai.hand.filter(c => c.cost <= ai.energy);
    if (affordable.length === 0) break;

    const card = affordable[Math.floor(Math.random() * affordable.length)];
    const sourceCreature = ai.team.find(c => c.id === card.creatureId && c.currentHp > 0);
    if (!sourceCreature) {
      ai.hand = ai.hand.filter(c => c.id !== card.id);
      continue;
    }

    const target = human.team.find(c => c.currentHp > 0);
    if (!target && card.type !== 'buff' && card.type !== 'heal' && card.type !== 'shield') {
      break;
    }

    ai.energy -= card.cost;
    ai.hand = ai.hand.filter(c => c.id !== card.id);
    const result = applyCard(card, sourceCreature, target, ai, human);

    game.lastAction = {
      type: 'CARD_PLAYED',
      playerIndex: aiIndex,
      card,
      result
    };

    checkDeaths(game);
    const winner = checkWinner(game);

    broadcastGameState(game, 'CARD_PLAYED');

    if (winner !== null) {
      endGame(game, winner);
      return;
    }

    played = true;
  }

  // AI ends turn
  setTimeout(() => {
    game.lastAction = { type: 'TURN_END', playerIndex: aiIndex };
    switchTurn(game);
  }, 800);
}

function checkDeaths(game) {
  game.players.forEach(player => {
    player.team.forEach(creature => {
      if (creature.currentHp <= 0) {
        creature.currentHp = 0;
        creature.isDead = true;
      }
    });
  });
}

function checkWinner(game) {
  for (let i = 0; i < 2; i++) {
    const allDead = game.players[i].team.every(c => c.currentHp <= 0);
    if (allDead) return 1 - i;
  }
  return null;
}

function endGame(game, winnerIndex) {
  game.state = 'ENDED';
  game.winner = winnerIndex;
  broadcastGameState(game, 'GAME_OVER');
  setTimeout(() => games.delete(game.id), 30000);
}

function broadcastGameState(game, eventType) {
  game.players.forEach((player, idx) => {
    if (!player.ws || player.isAI) return;
    if (player.ws.readyState !== WebSocket.OPEN) return;

    const opponentIdx = 1 - idx;
    const opponent = game.players[opponentIdx];

    // Sanitize opponent hand (don't reveal cards)
    const opponentHandCount = opponent.hand ? opponent.hand.length : 0;

    player.ws.send(JSON.stringify({
      type: eventType,
      playerIndex: idx,
      round: game.round,
      currentTurn: game.currentTurn,
      isMyTurn: game.currentTurn === idx,
      winner: game.winner,
      lastAction: game.lastAction,
      myTeam: player.team,
      opponentTeam: opponent.team,
      myEnergy: player.energy,
      myMaxEnergy: player.maxEnergy,
      opponentEnergy: opponent.energy,
      myHand: player.hand,
      opponentHandCount,
      opponentName: opponent.name
    }));
  });
}

// ============ GAME DATA ============

const CREATURES = [
  {
    name: 'Emberwing',
    type: 'Fire',
    maxHp: 420,
    atk: 10,
    spd: 8,
    emoji: '🔥',
    color: '#ff6b35',
    description: 'A fierce fire dragon with burning attacks',
    cards: [
      { name: 'Flame Slash', type: 'attack', cost: 1, power: 80, description: 'Deal 80 damage', emoji: '⚔️' },
      { name: 'Inferno', type: 'attack', cost: 2, power: 130, description: 'Deal 130 damage', emoji: '🔥' },
      { name: 'Dragon Scale', type: 'shield', cost: 1, power: 60, description: 'Gain 60 shield', emoji: '🛡️' },
    ]
  },
  {
    name: 'Tidecaller',
    type: 'Water',
    maxHp: 380,
    atk: 5,
    spd: 6,
    emoji: '🌊',
    color: '#4ecdc4',
    description: 'Ocean spirit that heals and endures',
    cards: [
      { name: 'Tidal Wave', type: 'attack', cost: 2, power: 100, description: 'Deal 100 damage', emoji: '💧' },
      { name: 'Healing Spring', type: 'heal', cost: 1, power: 80, description: 'Heal 80 HP', emoji: '💚' },
      { name: 'Aqua Barrier', type: 'shield', cost: 1, power: 50, description: 'Gain 50 shield', emoji: '🛡️' },
    ]
  },
  {
    name: 'Thornback',
    type: 'Plant',
    maxHp: 500,
    atk: 0,
    spd: 4,
    emoji: '🌿',
    color: '#56ab2f',
    description: 'Ancient tree guardian with high HP',
    cards: [
      { name: 'Vine Whip', type: 'attack', cost: 1, power: 70, description: 'Deal 70 damage', emoji: '🌱' },
      { name: 'Nature\'s Grasp', type: 'aoe', cost: 3, power: 50, description: 'Deal 50 to all enemies', emoji: '🌲' },
      { name: 'Photosynthesis', type: 'heal', cost: 1, power: 100, description: 'Heal 100 HP', emoji: '💚' },
    ]
  },
  {
    name: 'Stormclaw',
    type: 'Lightning',
    maxHp: 360,
    atk: 15,
    spd: 10,
    emoji: '⚡',
    color: '#f7971e',
    description: 'Fast striker with electric attacks',
    cards: [
      { name: 'Thunder Strike', type: 'attack', cost: 1, power: 90, description: 'Deal 90 damage', emoji: '⚡' },
      { name: 'Volt Chain', type: 'aoe', cost: 2, power: 40, description: 'Deal 40 to all enemies', emoji: '🌩️' },
      { name: 'Power Surge', type: 'buff', cost: 1, power: 0, atkBoost: 20, description: '+20 ATK this turn', emoji: '💪' },
    ]
  },
  {
    name: 'Frostmane',
    type: 'Ice',
    maxHp: 440,
    atk: 8,
    spd: 5,
    emoji: '❄️',
    color: '#a8edea',
    description: 'Ice wolf with freezing abilities',
    cards: [
      { name: 'Blizzard', type: 'aoe', cost: 2, power: 55, description: 'Deal 55 to all enemies', emoji: '❄️' },
      { name: 'Ice Fang', type: 'attack', cost: 1, power: 85, description: 'Deal 85 damage', emoji: '🐺' },
      { name: 'Frost Armor', type: 'shield', cost: 1, power: 80, description: 'Gain 80 shield', emoji: '🛡️' },
    ]
  },
  {
    name: 'Shadowpounce',
    type: 'Dark',
    maxHp: 340,
    atk: 20,
    spd: 12,
    emoji: '🌑',
    color: '#7c3aed',
    description: 'Shadowy assassin that hits hard',
    cards: [
      { name: 'Dark Slash', type: 'attack', cost: 1, power: 110, description: 'Deal 110 damage', emoji: '🌑' },
      { name: 'Soul Drain', type: 'heal', cost: 2, power: 60, description: 'Heal 60 HP', emoji: '💜' },
      { name: 'Nightmare', type: 'attack', cost: 2, power: 150, description: 'Deal 150 damage', emoji: '👁️' },
    ]
  }
];

// Add sequential IDs to creatures and their cards
CREATURES.forEach((c, i) => {
  c.id = i;
  c.cards.forEach((card, j) => {
    card.id = `${i}_${j}`;
    card.cost = card.cost || 1;
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🎮 Axiom Clash server running!`);
  console.log(`🌐 Open http://localhost:${PORT} in your browser`);
  console.log(`\nPress Ctrl+C to stop.\n`);
});