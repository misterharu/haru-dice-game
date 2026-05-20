const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ========================
// 게임방 관리
// ========================
const rooms = {};

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function createRoom(hostId, hostName, settings) {
  let code;
  do {
    code = generateRoomCode();
  } while (rooms[code]);

  rooms[code] = {
    code,
    hostId,
    players: [{
      id: hostId,
      name: hostName,
      score: 0,
      totalScore: 0,
      rolls: [],
      isHost: true,
      isReady: true,
      connected: true
    }],
    state: 'lobby',       // lobby | playing | round_end | game_over
    settings: {
      rounds: settings.rounds || 3,
      diceCount: settings.diceCount || 2,
      diceSides: settings.diceSides || 6,
      rollDelay: 500        // ms between dice roll events
    },
    currentRound: 0,
    currentPlayerIndex: 0,
    roundRolls: [],         // 현재 라운드에서 굴린 결과들
    allRoundResults: [],    // 전체 라운드 결과
    createdAt: Date.now()
  };
  return rooms[code];
}

function getRoom(code) {
  return rooms[code] || null;
}

function removeRoom(code) {
  delete rooms[code];
}

function getPlayer(room, playerId) {
  return room.players.find(p => p.id === playerId);
}

function getRoomSafeState(room) {
  // 클라이언트에 보낼 방 상태 (민감 정보 제외)
  return {
    code: room.code,
    hostId: room.hostId,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      score: p.score,
      totalScore: p.totalScore,
      rolls: p.rolls,
      isHost: p.isHost,
      isReady: p.isReady,
      connected: p.connected
    })),
    state: room.state,
    settings: room.settings,
    currentRound: room.currentRound,
    currentPlayerIndex: room.currentPlayerIndex,
    roundRolls: room.roundRolls,
    allRoundResults: room.allRoundResults
  };
}

// ========================
// Socket.io 이벤트
// ========================
io.on('connection', (socket) => {
  console.log(`[접속] ${socket.id}`);

  // ----- 방 만들기 -----
  socket.on('create_room', ({ name, settings }) => {
    if (!name || name.trim().length === 0) {
      return socket.emit('error', { message: '닉네임을 입력해주세요.' });
    }
    const playerName = name.trim().substring(0, 12);
    const room = createRoom(socket.id, playerName, settings || {});
    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.data.playerName = playerName;

    console.log(`[방 생성] ${room.code} - 호스트: ${playerName}`);
    socket.emit('room_created', {
      roomCode: room.code,
      room: getRoomSafeState(room)
    });
  });

  // ----- 방 입장 -----
  socket.on('join_room', ({ name, roomCode }) => {
    if (!name || name.trim().length === 0) {
      return socket.emit('error', { message: '닉네임을 입력해주세요.' });
    }
    const code = roomCode.trim().toUpperCase();
    const room = getRoom(code);

    if (!room) {
      return socket.emit('error', { message: '방을 찾을 수 없어요. 방 코드를 확인해주세요.' });
    }
    if (room.state !== 'lobby') {
      return socket.emit('error', { message: '이미 게임이 진행 중인 방이에요.' });
    }
    if (room.players.length >= 10) {
      return socket.emit('error', { message: '방이 꽉 찼어요. (최대 10명)' });
    }

    const playerName = name.trim().substring(0, 12);
    // 중복 닉네임 체크
    if (room.players.some(p => p.name === playerName)) {
      return socket.emit('error', { message: `"${playerName}"은 이미 사용 중인 닉네임이에요.` });
    }

    const newPlayer = {
      id: socket.id,
      name: playerName,
      score: 0,
      totalScore: 0,
      rolls: [],
      isHost: false,
      isReady: true,
      connected: true
    };
    room.players.push(newPlayer);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.playerName = playerName;

    console.log(`[방 입장] ${code} - ${playerName}`);

    // 본인에게 입장 확인
    socket.emit('room_joined', {
      roomCode: code,
      room: getRoomSafeState(room)
    });

    // 방 전체에 새 플레이어 알림
    socket.to(code).emit('player_joined', {
      player: newPlayer,
      room: getRoomSafeState(room)
    });
  });

  // ----- 게임 시작 -----
  socket.on('start_game', () => {
    const roomCode = socket.data.roomCode;
    const room = getRoom(roomCode);
    if (!room) return;
    if (room.hostId !== socket.id) {
      return socket.emit('error', { message: '호스트만 게임을 시작할 수 있어요.' });
    }
    if (room.players.length < 2) {
      return socket.emit('error', { message: '최소 2명이 있어야 게임을 시작할 수 있어요.' });
    }
    if (room.state !== 'lobby') {
      return socket.emit('error', { message: '이미 게임이 진행 중이에요.' });
    }

    // 플레이어 순서 랜덤 섞기
    room.players = room.players.sort(() => Math.random() - 0.5);
    room.state = 'playing';
    room.currentRound = 1;
    room.currentPlayerIndex = 0;
    room.roundRolls = [];
    room.allRoundResults = [];

    console.log(`[게임 시작] ${roomCode} - ${room.players.length}명, ${room.settings.rounds}라운드`);

    io.to(roomCode).emit('game_started', {
      room: getRoomSafeState(room),
      currentPlayer: room.players[0]
    });
  });

  // ----- 주사위 굴리기 -----
  socket.on('roll_dice', () => {
    const roomCode = socket.data.roomCode;
    const room = getRoom(roomCode);
    if (!room) return;
    if (room.state !== 'playing') {
      return socket.emit('error', { message: '지금은 굴릴 수 없어요.' });
    }

    const currentPlayer = room.players[room.currentPlayerIndex];
    if (currentPlayer.id !== socket.id) {
      return socket.emit('error', { message: '지금은 내 차례가 아니에요.' });
    }

    // 주사위 굴리기 계산
    const { diceCount, diceSides } = room.settings;
    const diceResults = [];
    let total = 0;
    for (let i = 0; i < diceCount; i++) {
      const result = Math.floor(Math.random() * diceSides) + 1;
      diceResults.push(result);
      total += result;
    }

    // 결과 저장
    currentPlayer.rolls.push({ round: room.currentRound, dice: diceResults, total });
    currentPlayer.score += total;
    currentPlayer.totalScore += total;

    const rollResult = {
      playerId: currentPlayer.id,
      playerName: currentPlayer.name,
      round: room.currentRound,
      dice: diceResults,
      total,
      playerIndex: room.currentPlayerIndex
    };
    room.roundRolls.push(rollResult);

    console.log(`[주사위] ${roomCode} - ${currentPlayer.name}: ${diceResults.join(',')} = ${total}`);

    // 전체에 결과 브로드캐스트
    io.to(roomCode).emit('dice_rolled', {
      rollResult,
      room: getRoomSafeState(room)
    });

    // 다음 플레이어로 넘어가기 (딜레이 후)
    setTimeout(() => {
      room.currentPlayerIndex++;

      if (room.currentPlayerIndex >= room.players.length) {
        // 이번 라운드 종료
        const roundResult = {
          round: room.currentRound,
          rolls: [...room.roundRolls],
          winner: [...room.roundRolls].sort((a, b) => b.total - a.total)[0]
        };
        room.allRoundResults.push(roundResult);
        room.roundRolls = [];

        if (room.currentRound >= room.settings.rounds) {
          // 게임 종료
          room.state = 'game_over';

          // 최종 순위 계산
          const finalRanking = [...room.players]
            .sort((a, b) => b.totalScore - a.totalScore)
            .map((p, idx) => ({
              rank: idx + 1,
              id: p.id,
              name: p.name,
              totalScore: p.totalScore,
              rolls: p.rolls
            }));

          console.log(`[게임 종료] ${roomCode} - 우승: ${finalRanking[0].name}`);

          io.to(roomCode).emit('game_over', {
            finalRanking,
            allRoundResults: room.allRoundResults,
            room: getRoomSafeState(room)
          });
        } else {
          // 다음 라운드
          room.currentRound++;
          room.currentPlayerIndex = 0;

          io.to(roomCode).emit('round_end', {
            roundResult,
            nextRound: room.currentRound,
            room: getRoomSafeState(room),
            currentPlayer: room.players[0]
          });
        }
      } else {
        // 다음 플레이어 차례
        const nextPlayer = room.players[room.currentPlayerIndex];
        io.to(roomCode).emit('next_turn', {
          currentPlayer: nextPlayer,
          room: getRoomSafeState(room)
        });
      }
    }, room.settings.rollDelay);
  });

  // ----- 게임 재시작 (로비로 돌아가기) -----
  socket.on('restart_game', () => {
    const roomCode = socket.data.roomCode;
    const room = getRoom(roomCode);
    if (!room) return;
    if (room.hostId !== socket.id) {
      return socket.emit('error', { message: '호스트만 재시작할 수 있어요.' });
    }

    // 점수 초기화
    room.players.forEach(p => {
      p.score = 0;
      p.totalScore = 0;
      p.rolls = [];
    });
    room.state = 'lobby';
    room.currentRound = 0;
    room.currentPlayerIndex = 0;
    room.roundRolls = [];
    room.allRoundResults = [];

    io.to(roomCode).emit('game_restarted', {
      room: getRoomSafeState(room)
    });
  });

  // ----- 연결 해제 -----
  socket.on('disconnect', () => {
    const roomCode = socket.data.roomCode;
    const room = getRoom(roomCode);
    if (!room) return;

    const player = getPlayer(room, socket.id);
    if (player) {
      player.connected = false;
      console.log(`[연결 해제] ${roomCode} - ${player.name}`);
    }

    // 모든 플레이어가 나간 경우 방 삭제
    const connectedPlayers = room.players.filter(p => p.connected);
    if (connectedPlayers.length === 0) {
      console.log(`[방 삭제] ${roomCode} - 플레이어 없음`);
      removeRoom(roomCode);
      return;
    }

    // 호스트가 나간 경우 다음 연결된 플레이어에게 호스트 이전
    if (room.hostId === socket.id) {
      const newHost = connectedPlayers[0];
      newHost.isHost = true;
      room.hostId = newHost.id;
      console.log(`[호스트 이전] ${roomCode} - ${newHost.name}`);
    }

    // 게임 중에 차례인 플레이어가 나갔을 경우 자동 처리
    if (room.state === 'playing') {
      const currentPlayer = room.players[room.currentPlayerIndex];
      if (currentPlayer && currentPlayer.id === socket.id) {
        // 강제로 0점 처리하고 다음으로 넘기기
        socket.data.roomCode = roomCode; // 임시로 복원
        // disconnect 된 플레이어의 roll을 서버에서 처리
        currentPlayer.rolls.push({ round: room.currentRound, dice: [0], total: 0, skipped: true });
        const rollResult = {
          playerId: currentPlayer.id,
          playerName: currentPlayer.name,
          round: room.currentRound,
          dice: [0],
          total: 0,
          skipped: true,
          playerIndex: room.currentPlayerIndex
        };
        room.roundRolls.push(rollResult);
        io.to(roomCode).emit('player_skipped', {
          player: currentPlayer,
          room: getRoomSafeState(room)
        });
      }
    }

    // 방에 플레이어 떠남 알림
    io.to(roomCode).emit('player_left', {
      playerId: socket.id,
      playerName: player ? player.name : '알 수 없음',
      room: getRoomSafeState(room)
    });
  });
});

// ========================
// HTTP 라우트
// ========================
app.get('/health', (req, res) => {
  res.json({ status: 'ok', rooms: Object.keys(rooms).length });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========================
// 서버 시작
// ========================
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🎲 하루 게임 서버 실행 중 → http://localhost:${PORT}`);
});

// 빈 방 주기적 정리 (1시간마다)
setInterval(() => {
  const now = Date.now();
  for (const code in rooms) {
    const room = rooms[code];
    const age = now - room.createdAt;
    const hasConnected = room.players.some(p => p.connected);
    if (!hasConnected || age > 3600000) {
      console.log(`[방 만료 정리] ${code}`);
      delete rooms[code];
    }
  }
}, 3600000);
