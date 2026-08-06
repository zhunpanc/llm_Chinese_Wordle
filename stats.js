'use strict';

/**
 * 统计与战绩持久化 —— 使用 data/stats.json 文件存储（零依赖）。
 * 所有读写均为同步操作（数据量极小），在 Node 单线程事件循环中是原子的。
 */

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, 'data');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const HISTORY_LIMIT = 20; // 历史战绩最多保留最近 20 局

const DEFAULT_STATS = {
  totalGames: 0,
  wins: 0,
  losses: 0,
  totalScore: 0,
  bestScore: 0,
  bestGame: null, // { id, result, turns, score, answer, finishedAt }
  history: [],    // 最近 N 局，新的在前
};

/** 读取统计；文件不存在或损坏时返回默认值 */
function loadStats() {
  try {
    const raw = fs.readFileSync(STATS_FILE, 'utf8');
    const data = JSON.parse(raw);
    return { ...DEFAULT_STATS, ...data };
  } catch {
    return { ...DEFAULT_STATS };
  }
}

function saveStats(stats) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATS_FILE, JSON.stringify(stats, null, 2), 'utf8');
}

/**
 * 记录一局结束的结果并更新统计。
 * @param {{id: string, result: 'won'|'lost', turns: number, score: number, answer: string, finishedAt: string}} entry
 */
function recordGame(entry) {
  const stats = loadStats();
  stats.totalGames += 1;
  if (entry.result === 'won') {
    stats.wins += 1;
    stats.totalScore += entry.score;
    if (entry.score > stats.bestScore) {
      stats.bestScore = entry.score;
      stats.bestGame = entry;
    }
  } else {
    stats.losses += 1;
  }
  stats.history.unshift(entry);
  if (stats.history.length > HISTORY_LIMIT) {
    stats.history = stats.history.slice(0, HISTORY_LIMIT);
  }
  saveStats(stats);
  return stats;
}

/** 对外展示的统计（附带计算好的胜率） */
function statsPublic() {
  const stats = loadStats();
  return {
    totalGames: stats.totalGames,
    wins: stats.wins,
    losses: stats.losses,
    winRate: stats.totalGames > 0 ? Number((stats.wins / stats.totalGames).toFixed(3)) : 0,
    totalScore: stats.totalScore,
    bestScore: stats.bestScore,
    bestGame: stats.bestGame,
    history: stats.history,
  };
}

module.exports = { loadStats, recordGame, statsPublic, STATS_FILE, DEFAULT_STATS };
