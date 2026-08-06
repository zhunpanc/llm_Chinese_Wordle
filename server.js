#!/usr/bin/env node
'use strict';

/**
 * 猜成语（成语 Wordle）—— 面向 AI(LLM) 的中文填词游戏 HTTP 服务。
 *
 * 零依赖，仅使用 Node.js 原生模块。
 *
 * 启动：node server.js [端口]     （默认 3000，也可用环境变量 PORT 指定）
 * 调试：SEED_ANSWER=画蛇添足 node server.js   （每局答案固定为指定成语，便于测试/演示）
 */

const http = require('node:http');
const { URL } = require('node:url');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WORDS, isValidWord } = require('./words.js');
const { recordGame, statsPublic } = require('./stats.js');

const PORT = Number(process.env.PORT || process.argv[2] || 3000);
const MAX_GUESSES = 6;
const ANSWER_LENGTH = 4;
const GAME_TTL_MS = 2 * 60 * 60 * 1000;      // 游戏 2 小时后自动清理
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;  // 每 10 分钟清理一次
const SEED_ANSWER = process.env.SEED_ANSWER || null; // 调试/演示用：固定答案

// ---------------- 难度配置 ----------------

/** 难度：本次游戏的答案池大小（从全词库随机抽取） */
const DIFFICULTIES = {
  easy: { label: '简单', poolSize: 50 },
  medium: { label: '中等', poolSize: 100 },
  hard: { label: '困难', poolSize: 150 },
};
const DEFAULT_DIFFICULTY = 'easy';

// ---------------- 游戏存储 ----------------

/** @type {Map<string, Game>} */
const games = new Map();

/**
 * @typedef {Object} Game
 * @property {string} id
 * @property {'easy'|'medium'|'hard'} difficulty
 * @property {number} poolSize         // 答案池大小
 * @property {string[]} pool           // 本次游戏的答案池（随机抽取）
 * @property {string} answer
 * @property {'playing'|'won'|'lost'} status
 * @property {number} maxGuesses
 * @property {Array<{word: string, feedback: Array<'correct'|'present'|'absent'>}>} guesses
 * @property {number} createdAt
 */

/** 从全词库随机抽取 count 个不重复成语（Fisher–Yates 洗牌取前 count） */
function pickPool(count) {
  const shuffled = [...WORDS];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, count);
}

function createGame(difficulty) {
  const cfg = DIFFICULTIES[difficulty] || DIFFICULTIES[DEFAULT_DIFFICULTY];
  const id = crypto.randomBytes(4).toString('hex'); // 8 位十六进制，足够短且唯一
  const pool = pickPool(cfg.poolSize);
  const game = {
    id,
    difficulty: difficulty || DEFAULT_DIFFICULTY,
    poolSize: cfg.poolSize,
    pool,
    answer: SEED_ANSWER && isValidWord(SEED_ANSWER) ? SEED_ANSWER : pool[Math.floor(Math.random() * pool.length)],
    status: 'playing',
    maxGuesses: MAX_GUESSES,
    guesses: [],
    createdAt: Date.now(),
  };
  games.set(id, game);
  return game;
}

/** 对外暴露的游戏状态（答案未揭晓时保密，答案池始终可见） */
function gamePublic(game) {
  return {
    id: game.id,
    difficulty: game.difficulty,
    poolSize: game.poolSize,
    pool: game.pool,
    status: game.status,
    maxGuesses: game.maxGuesses,
    turn: game.guesses.length,
    guesses: game.guesses,
    // 仅当游戏已结束才揭示答案
    answer: game.status !== 'playing' ? game.answer : undefined,
    // 游戏结束后的本局得分：第 1 次猜中 6 分 … 第 6 次 1 分，失败 0 分
    score: game.status === 'playing' ? undefined : (game.score || 0),
  };
}

// ---------------- Wordle 反馈算法 ----------------

/**
 * 计算一次猜测的逐字反馈（正确处理重复字）。
 * @param {string} guess
 * @param {string} answer
 * @returns {Array<'correct'|'present'|'absent'>}
 */
function evaluateGuess(guess, answer) {
  const n = answer.length;
  const feedback = new Array(n).fill('absent');
  const remaining = {};
  for (const ch of answer) remaining[ch] = (remaining[ch] || 0) + 1;

  // 第一遍：位置与字都正确的标 correct
  for (let i = 0; i < n; i++) {
    if (guess[i] === answer[i]) {
      feedback[i] = 'correct';
      remaining[guess[i]] -= 1;
    }
  }
  // 第二遍：字在答案中但位置不对的标 present（受剩余次数约束）
  for (let i = 0; i < n; i++) {
    if (feedback[i] !== 'correct' && (remaining[guess[i]] || 0) > 0) {
      feedback[i] = 'present';
      remaining[guess[i]] -= 1;
    }
  }
  return feedback;
}

// ---------------- HTTP 工具 ----------------

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: code, message });
}

/** 读取并解析 JSON 请求体（默认限制 64KB） */
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** 服务 public/ 下的静态文件（防路径穿越） */
function serveStatic(res, pathname) {
  const publicDir = path.join(__dirname, 'public');
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(publicDir, rel);

  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
    sendError(res, 403, 'forbidden', '路径不合法');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendError(res, 404, 'not_found', `找不到资源: ${pathname}`);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------------- 路由 ----------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;
  const { method } = req;

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  try {
    // 静态页面（非 /api 路径都尝试从 public/ 读取）
    if (method === 'GET' && !pathname.startsWith('/api')) {
      serveStatic(res, pathname);
      return;
    }

    // ---- GET /api/health ----
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        service: 'chengyu-wordle',
        version: 1,
        time: new Date().toISOString(),
        activeGames: games.size,
        lexiconSize: WORDS.length,
        difficulties: {
          easy: DIFFICULTIES.easy.poolSize,
          medium: DIFFICULTIES.medium.poolSize,
          hard: DIFFICULTIES.hard.poolSize,
        },
      });
      return;
    }

    // ---- GET /api/rules —— 给 LLM 阅读的游戏规则 ----
    if (pathname === '/api/rules' && method === 'GET') {
      sendJson(res, 200, {
        game: 'chengyu-wordle',
        name: '猜成语（成语 Wordle）',
        description: '一个隐藏的四字成语，每次猜一个词库中的成语，根据逐字反馈推理出答案。难度决定答案池的大小：池越小越容易锁定答案。',
        rules: [
          `答案是一个 ${ANSWER_LENGTH} 字的成语，每局游戏开始时从「答案池」中随机选定（调试模式下可用 SEED_ANSWER 固定）。`,
          '创建游戏时指定难度（POST /api/game，body 为 {"difficulty":"easy"|"medium"|"hard"}，缺省为 easy）。',
          `难度决定答案池大小：easy 从全词库随机抽 50 个；medium 抽 100 个；hard 抽 150 个。答案只可能来自本次游戏的答案池（响应中的 pool 字段，LLM 可据此缩小搜索范围）。`,
          `每局最多可猜 ${MAX_GUESSES} 次。`,
          '猜测可以是词库（GET /api/words，共 343 个）中的任意四字成语，不限于答案池；非法词请求被拒绝且不消耗次数。',
          '每次猜测返回逐字反馈，每个字有三种状态：correct（该字在答案中且位置正确）、present（该字在答案中但位置不对）、absent（该字不在答案中）。',
          '重复字处理：若答案中某字只出现一次，而猜测中出现两次，则只有一次能得到 present/correct，另一次为 absent。',
          '猜中后游戏结束并揭示答案；次数用尽则失败并揭示答案。',
          '计分：猜中的次数越少得分越高，第 1 次猜中得 6 分，第 2 次 5 分……第 6 次 1 分；失败得 0 分。',
          '每次游戏结束都会更新战绩统计（GET /api/stats）：总局数、胜率、总分、最佳成绩与最近 20 局历史。',
        ],
        feedback_codes: {
          correct: '该字在答案中且位置正确',
          present: '该字在答案中但位置不对',
          absent: '该字不在答案中',
        },
        endpoints: [
          { method: 'GET', path: '/api/health', description: '健康检查' },
          { method: 'GET', path: '/api/rules', description: '本规则说明' },
          { method: 'GET', path: '/api/words', description: '词库（所有可用的猜测词）' },
          { method: 'GET', path: '/api/stats', description: '战绩统计（总局数/胜率/最佳成绩/最近20局历史）' },
          { method: 'POST', path: '/api/game', description: '创建新游戏，body 可选 {"difficulty":"easy"|"medium"|"hard"}（缺省 easy）' },
          { method: 'GET', path: '/api/game/:id', description: '查询游戏当前状态' },
          { method: 'POST', path: '/api/game/:id/guess', description: '提交一次猜测，body 为 {"word": "四字成语"}' },
        ],
      });
      return;
    }

    // ---- GET /api/words —— 词库 ----
    if (pathname === '/api/words' && method === 'GET') {
      sendJson(res, 200, { count: WORDS.length, words: WORDS });
      return;
    }

    // ---- GET /api/stats —— 战绩统计 ----
    if (pathname === '/api/stats' && method === 'GET') {
      sendJson(res, 200, { stats: statsPublic() });
      return;
    }

    // ---- POST /api/game —— 创建游戏 ----
    if (pathname === '/api/game' && method === 'POST') {
      const body = await readBody(req);
      const difficulty = body.difficulty || DEFAULT_DIFFICULTY;
      if (!DIFFICULTIES[difficulty]) {
        sendError(res, 400, 'invalid_difficulty', `难度必须是 easy/medium/hard 之一，收到 "${difficulty}"`);
        return;
      }
      const game = createGame(difficulty);
      sendJson(res, 201, {
        game: gamePublic(game),
        message: `游戏已创建（难度：${DIFFICULTIES[difficulty].label}，答案池 ${DIFFICULTIES[difficulty].poolSize} 个成语），开始猜吧！`,
      });
      return;
    }

    // ---- /api/game/:id 与 /api/game/:id/guess ----
    const gameMatch = pathname.match(/^\/api\/game\/([0-9a-f]+)$/);
    const guessMatch = pathname.match(/^\/api\/game\/([0-9a-f]+)\/guess$/);
    if (gameMatch || guessMatch) {
      const game = games.get(gameMatch ? gameMatch[1] : guessMatch[1]);
      if (!game) {
        sendError(res, 404, 'game_not_found', '游戏不存在或已过期（游戏在创建 2 小时后自动清理）');
        return;
      }

      // GET /api/game/:id —— 查询状态
      if (gameMatch && method === 'GET') {
        sendJson(res, 200, { game: gamePublic(game) });
        return;
      }

      // POST /api/game/:id/guess —— 提交猜测
      if (guessMatch && method === 'POST') {
        const body = await readBody(req);
        const word = typeof body.word === 'string' ? body.word.trim() : '';

        if (!isValidWord(word)) {
          sendError(res, 400, 'invalid_word', `"${word || '(空)'}" 不是词库中的四字成语，可 GET /api/words 查看全部可用词`);
          return;
        }
        if (game.status !== 'playing') {
          sendError(res, 409, 'game_over', `游戏已结束（${game.status === 'won' ? '胜利' : '失败'}），答案为「${game.answer}」，请创建新游戏`);
          return;
        }

        const feedback = evaluateGuess(word, game.answer);
        const won = feedback.every((f) => f === 'correct');
        game.guesses.push({ word, feedback });
        if (won) {
          game.status = 'won';
          game.score = MAX_GUESSES - game.guesses.length + 1; // 第 1 次 6 分 … 第 6 次 1 分
        } else if (game.guesses.length >= game.maxGuesses) {
          game.status = 'lost';
          game.score = 0;
        }
        if (game.status !== 'playing') {
          recordGame({
            id: game.id,
            difficulty: game.difficulty,
            poolSize: game.poolSize,
            result: game.status,
            turns: game.guesses.length,
            score: game.score,
            answer: game.answer,
            finishedAt: new Date().toISOString(),
          });
        }

        const gameOver = game.status !== 'playing';
        const message = won
          ? '恭喜，猜对了！'
          : game.status === 'lost'
            ? `次数用尽，答案是「${game.answer}」。`
            : `第 ${game.guesses.length}/${game.maxGuesses} 次猜测完成，继续推理。`;

        sendJson(res, 200, {
          guess: { word, feedback },
          game: gamePublic(game),
          won,
          gameOver,
          message,
        });
        return;
      }

      sendError(res, 405, 'method_not_allowed', `不支持 ${method} 方法`);
      return;
    }

    sendError(res, 404, 'not_found', `未知接口: ${method} ${pathname}`);
  } catch (err) {
    const code = err.message === 'invalid_json' ? 'invalid_json' : err.message === 'body_too_large' ? 'body_too_large' : 'bad_request';
    const msg = code === 'invalid_json' ? '请求体必须是合法 JSON' : err.message;
    sendError(res, code === 'bad_request' ? 400 : 400, code, msg);
  }
});

// ---------------- 定时清理过期游戏 ----------------

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, g] of games) {
    if (now - g.createdAt > GAME_TTL_MS) games.delete(id);
  }
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

// ---------------- 启动 ----------------

server.listen(PORT, () => {
  console.log(`猜成语（成语 Wordle）服务已启动`);
  console.log(`  网页端:   http://localhost:${PORT}`);
  console.log(`  规则 API: http://localhost:${PORT}/api/rules`);
  console.log(`  词库规模: ${WORDS.length} 个成语${SEED_ANSWER ? `（调试模式：答案固定为「${SEED_ANSWER}」）` : ''}`);
});
