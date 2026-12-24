const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');

const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Game Server is Running');
});

const wss = new WebSocket.Server({ server });
const players = {};
let worldBlocks = {};
let openDoors = {};

const WORLD_LIMIT = 250;
const Y_MIN = -60;
const Y_MAX = 200;
const MAX_SPEED_PER_SEC = 25;
const MIN_MOVE_INTERVAL_MS = 25;
const MAX_CHAT_LEN = 250;
const MAX_NAME_LEN = 17;
const MAX_DAMAGE = 10;
const DOOR_COLOR = 0xFFEE00;

const SAVE_FILE = 'world_save.json';
if (fs.existsSync(SAVE_FILE)) {
    try {
        const data = fs.readFileSync(SAVE_FILE, 'utf8');
        worldBlocks = JSON.parse(data);
        if (worldBlocks.blocks) worldBlocks = worldBlocks.blocks;
        console.log(`Загружено ${Object.keys(worldBlocks).length} изменённых блоков.`);
    } catch (e) {
        console.error('Ошибка загрузки мира:', e);
    }
}

function saveWorld() {
    try {
        fs.writeFileSync(SAVE_FILE, JSON.stringify(worldBlocks), 'utf8');
    } catch (e) {
        console.error('Ошибка сохранения мира:', e);
    }
}

const ZOMBIE_MAX = 10;
const ZOMBIE_SPEED = 0.16;
// Карта в клиенте имеет WORLD = 200, поэтому зомби должны оставаться внутри этой границы.
// WORLD_LIMIT = 250 относится к серверному лимиту игроков и для зомби слишком велик.
const ZOMBIE_LIMIT = 199;
const serverZombies = [];
const zombieObstacleMap = new Map();
let nextZombieId = 1;

function spawnServerZombie() {
    for (let attempt = 0; attempt < 30; attempt++) {
        const x = Math.floor((Math.random() - 0.5) * 200 * 1.5);
        const z = Math.floor((Math.random() - 0.5) * 200 * 1.5);
        const dist = Math.sqrt(x * x + z * z);
        if (dist > 180) continue;

        serverZombies.push({
            id: 'z' + (nextZombieId++),
            x: x, y: 5, z: z,
            hp: 4,
            dirX: Math.cos(Math.random() * Math.PI * 2),
            dirZ: Math.sin(Math.random() * Math.PI * 2),
            dirY: 0,
            changeDirTimer: 3 + Math.random() * 5
        });
        return true;
    }
    return false;
}

function isZombieBlocked(z, x, zPos) {
    const blocked = zombieObstacleMap.get(z.id);
    if (!blocked) return false;
    const key = Math.round(x) + ',' + Math.round(zPos);
    return blocked.has(key);
}

function updateServerZombies(dt) {
    for (const z of serverZombies) {
        if (z.hp <= 0) continue;

        // На случай, если зомби уже оказался за пределами карты в старом состоянии.
        z.x = Math.max(-ZOMBIE_LIMIT, Math.min(ZOMBIE_LIMIT, z.x));
        z.z = Math.max(-ZOMBIE_LIMIT, Math.min(ZOMBIE_LIMIT, z.z));

        z.changeDirTimer -= dt / 1000;
        if (z.changeDirTimer <= 0) {
            z.dirX = Math.cos(Math.random() * Math.PI * 2);
            z.dirZ = Math.sin(Math.random() * Math.PI * 2);
            z.changeDirTimer = 3 + Math.random() * 5;
        }

        const oldX = z.x;
        const oldZ = z.z;
        const dirLen = Math.sqrt(z.dirX * z.dirX + z.dirZ * z.dirZ);

        if (dirLen > 0) {
            const stepX = (z.dirX / dirLen) * ZOMBIE_SPEED;
            const stepZ = (z.dirZ / dirLen) * ZOMBIE_SPEED;
            const candidates = [
                [z.dirX, z.dirZ],
                [-z.dirZ, z.dirX],
                [z.dirZ, -z.dirX],
                [-z.dirX, -z.dirZ]
            ];
            let moved = false;

            // Если впереди блок, пробуем обойти его сбоку, а не шагать на месте.
            for (const [dirX, dirZ] of candidates) {
                const len = Math.hypot(dirX, dirZ) || 1;
                const nextX = z.x + (dirX / len) * ZOMBIE_SPEED;
                const nextZ = z.z + (dirZ / len) * ZOMBIE_SPEED;
                if (nextX < -ZOMBIE_LIMIT || nextX > ZOMBIE_LIMIT ||
                    nextZ < -ZOMBIE_LIMIT || nextZ > ZOMBIE_LIMIT) continue;
                if (isZombieBlocked(z, nextX, nextZ)) continue;

                z.x = nextX;
                z.z = nextZ;
                z.dirX = dirX / len;
                z.dirZ = dirZ / len;
                moved = true;
                break;
            }

            if (!moved) {
                // В тесном тупике меняем направление и пробуем снова на следующем тике.
                z.dirX = -z.dirX;
                z.dirZ = -z.dirZ;
                z.changeDirTimer = Math.min(z.changeDirTimer, 0.35);
            }
        }

        z.dirY = Math.atan2(z.dirX, z.dirZ);

        const movedDist = Math.sqrt((z.x - oldX) ** 2 + (z.z - oldZ) ** 2);
        if (movedDist < 0.001) {
            z.dirX = Math.cos(Math.random() * Math.PI * 2);
            z.dirZ = Math.sin(Math.random() * Math.PI * 2);
        }
    }

    for (let i = serverZombies.length - 1; i >= 0; i--) {
        if (serverZombies[i].hp <= 0) {
            const deathX = serverZombies[i].x;
            const deathZ = serverZombies[i].z;

            // 50% шанс выпадения пистолета.
            if (Math.random() < 0.50) {
                const dropMsg = JSON.stringify({
                    type: 'spawnDrop',
                    itemId: 'glock',
                    x: deathX,
                    y: 5,
                    z: deathZ
                });
                wss.clients.forEach((client) => {
                    if (client.readyState === WebSocket.OPEN) client.send(dropMsg);
                });
            }

            zombieObstacleMap.delete(serverZombies[i].id);
            serverZombies.splice(i, 1);
        }
    }
}

for (let i = 0; i < ZOMBIE_MAX; i++) spawnServerZombie();
setInterval(() => {
    if (Object.keys(players).length === 0) return;
    updateServerZombies(100);
    if (serverZombies.length < ZOMBIE_MAX) spawnServerZombie();
    const msg = JSON.stringify({ type: 'zombiesUpdate', zombies: serverZombies });
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) client.send(msg);
    });
}, 100);

function sendPlayerList() {
    const list = {};
    for (const id in players) list[id] = players[id].name;
    const msg = JSON.stringify({ type: 'playerList', list: list });
    wss.clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) client.send(msg);
    });
}

function isFiniteNumber(v) { return typeof v === 'number' && isFinite(v); }
function sanitizeAppearance(input, current) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return current;
    const allowed = {
        skin: ['light', 'white', 'tan', 'brown', 'dark'],
        hair: ['none', 'longBlack', 'longBlond', 'shortBrown', 'blackBun', 'redPonytail', 'orangeSpiky'],
        eyes: ['none', 'glasses', 'sunglasses'],
        beard: ['none', 'short', 'long', 'mustache'],
        body: ['hoodie_pink_01.png', 'hoodie_blue_01.png', 'sweater_pink_01.png',
            'sweater_blue_01.png', 'sweater_black_01.png', 'tank_top_white_01.png'],
        legs: ['pants_01.png', 'shorts_01.png', 'pants_pink_01.png', 'shorts_pink_01.png',
            'pants_green_01.png', 'shorts_green_01.png', 'pants_black_01.png',
            'shorts_black_01.png', 'pants_orange_01.png', 'shorts_orange_01.png',
            'pants_purple_01.png', 'shorts_purple_01.png']
    };
    const result = { ...current };
    for (const key of Object.keys(allowed)) {
        if (typeof input[key] === 'string' && allowed[key].includes(input[key])) {
            result[key] = input[key];
        }
    }
    return result;
}
function isInsideWorld(x, y, z) {
    return Math.abs(x) <= WORLD_LIMIT && Math.abs(z) <= WORLD_LIMIT && y >= Y_MIN && y <= Y_MAX;
}
function isMoveValid(player, x, y, z) {
    const now = Date.now();
    const dt = (now - player.lastMoveTime) / 1000;
    if (dt < MIN_MOVE_INTERVAL_MS / 1000) return false;
    const dx = x - player.x, dy = y - player.y, dz = z - player.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (player.lastMoveTime === 0) return true;
    if (dt <= 0) return false;
    return (dist / dt) <= MAX_SPEED_PER_SEC;
}

wss.on('connection', (ws) => {
    const id = Math.random().toString(36).substring(2, 9);

    players[id] = {
        id: id, name: 'Unnamed', x: 0, y: 2.2, z: 0, rotY: 0,
        appearance: {
            skin: 'light', hair: 'none', eyes: 'none',
            beard: 'none', body: 'hoodie_pink_01.png', legs: 'pants_01.png'
        },
        lastMoveTime: 0, violations: 0
    };

    const currentPlayers = {};
    for (const pid in players) currentPlayers[pid] = players[pid];

    ws.send(JSON.stringify({
        type: 'init', id: id, players: currentPlayers,
        worldBlocks: worldBlocks, openDoors: openDoors
    }));

    broadcast({ type: 'playerJoined', player: players[id] });
    sendPlayerList();

    ws.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            if (!data || typeof data.type !== 'string') return;
            const p = players[id];
            if (!p) return;

            if (data.type === 'setName') {
                if (typeof data.name !== 'string') return;
                let name = data.name.trim().slice(0, MAX_NAME_LEN);
                if (name.length === 0) name = 'Unnamed';
                p.name = name;
                sendPlayerList();
                broadcast({ type: 'sysMsg', text: `${name} joined the game` }, ws);
            }
            else if (data.type === 'setAppearance') {
                p.appearance = sanitizeAppearance(data.appearance, p.appearance);
                broadcast({ type: 'playerAppearance', id: id, appearance: p.appearance }, ws);
            }
            else if (data.type === 'move') {
                if (!isFiniteNumber(data.x) || !isFiniteNumber(data.y) || !isFiniteNumber(data.z) || !isFiniteNumber(data.rotY)) return;
                if (!isInsideWorld(data.x, data.y, data.z)) return;
                if (!isMoveValid(p, data.x, data.y, data.z)) {
                    p.violations++;
                    if (p.violations > 10) {
                        ws.send(JSON.stringify({ type: 'forcePosition', x: p.x, y: p.y, z: p.z, rotY: p.rotY }));
                    }
                    return;
                }
                p.violations = 0;
                p.x = data.x; p.y = data.y; p.z = data.z; p.rotY = data.rotY;
                p.lastMoveTime = Date.now();
                broadcast({ type: 'playerMoved', id: id, x: data.x, y: data.y, z: data.z, rotY: data.rotY, pitch: data.pitch || 0 }, ws);
            }
            else if (data.type === 'chat') {
                if (typeof data.text !== 'string') return;
                let text = data.text.slice(0, MAX_CHAT_LEN);
                if (text === '!wipe') {
                    worldBlocks = {}; openDoors = {}; saveWorld();
                    const clearMsg = JSON.stringify({ type: 'wipeWorld' });
                    wss.clients.forEach((client) => {
                        if (client.readyState === WebSocket.OPEN) client.send(clearMsg);
                    });
                    console.log('Мир очищен игроком ' + p.name);
                    return;
                }
                if (text.length === 0) return;
                broadcast({ type: 'chat', name: p.name, text: text });
            }
            else if (data.type === 'blockChange') {
                if (!isFiniteNumber(data.x) || !isFiniteNumber(data.y) || !isFiniteNumber(data.z)) return;
                if (!isInsideWorld(data.x, data.y, data.z)) return;
                const bx = Math.round(data.x), by = Math.round(data.y), bz = Math.round(data.z);
                if (!isInsideWorld(bx, by, bz)) return;
                if (data.blockId !== null) {
                    if (!isFiniteNumber(data.blockId)) return;
                    if (data.blockId < 0 || data.blockId > 0xFFFFFF) return;
                }
                const key = bx + ',' + by + ',' + bz;
                if (data.blockId === null) {
                    worldBlocks[key] = null;
                    if (openDoors[key]) delete openDoors[key];
                } else {
                    worldBlocks[key] = Math.floor(data.blockId);
                }
                saveWorld();
                broadcast({ type: 'blockChanged', x: bx, y: by, z: bz, blockId: data.blockId }, ws);
            }
            else if (data.type === 'toggleDoor') {
                const key = data.x + ',' + data.y + ',' + data.z;
                if (openDoors[key]) {
                    delete openDoors[key];
                } else {
                    openDoors[key] = true;
                }
                broadcast({ type: 'doorToggled', x: data.x, y: data.y, z: data.z, isOpen: !!openDoors[key] });
            }
            else if (data.type === 'zombieObstacles') {
                if (!Array.isArray(data.zombies)) return;
                for (const item of data.zombies.slice(0, ZOMBIE_MAX)) {
                    if (!item || typeof item.id !== 'string' || !Array.isArray(item.blocked)) continue;
                    const z = serverZombies.find(z => z.id === item.id);
                    if (!z) continue;
                    const blocked = new Set();
                    for (const cell of item.blocked.slice(0, 100)) {
                        if (typeof cell !== 'string') continue;
                        const parts = cell.split(',');
                        if (parts.length !== 2) continue;
                        const x = Number(parts[0]);
                        const zPos = Number(parts[1]);
                        if (!Number.isInteger(x) || !Number.isInteger(zPos)) continue;
                        if (Math.abs(x - z.x) > 5 || Math.abs(zPos - z.z) > 5) continue;
                        blocked.add(x + ',' + zPos);
                    }
                    zombieObstacleMap.set(item.id, blocked);
                }
            }
            else if (data.type === 'damageZombie') {
                if (typeof data.id !== 'string') return;
                if (!isFiniteNumber(data.amount)) return;
                if (data.amount <= 0 || data.amount > MAX_DAMAGE) return;
                const z = serverZombies.find(z => z.id === data.id);
                if (z) z.hp -= data.amount;
            }
        } catch (e) { console.error('Ошибка:', e); }
    });

    ws.on('close', () => {
        const pName = players[id] ? players[id].name : 'Unknown';
        delete players[id];
        broadcast({ type: 'playerLeft', id: id });
        broadcast({ type: 'sysMsg', text: `${pName} left the game` });
        sendPlayerList();
    });
});

function broadcast(data, excludeWs) {
    const msg = JSON.stringify(data);
    wss.clients.forEach((client) => {
        if (client !== excludeWs && client.readyState === WebSocket.OPEN) client.send(msg);
    });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Сервер запущен на порту ${PORT}`);
});
