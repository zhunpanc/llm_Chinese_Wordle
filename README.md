# 猜成语（成语 Wordle）· 面向 AI(LLM) 的中文填词游戏

一个零依赖、Node.js 原生 `http` 实现的成语猜谜游戏。游戏机制类似 Wordle，但针对中文改为**逐字反馈**：
隐藏一个四字成语，每次猜一个词库中的成语，服务端返回每个字的 `correct / present / absent` 反馈，最多 6 次猜中。

- **服务对象**：HTTP JSON API（供 LLM 调用），同时附带一个简单的网页端供人类游玩。
- **零依赖**：只用 Node.js 标准库，无需 `npm install`。

## 快速开始

```bash
cd wordle
node server.js          # 默认端口 3000
# 或指定端口
node server.js 8787
# 或环境变量
PORT=8787 node server.js
```

启动后：

- 网页端：<http://localhost:3000/>
- 规则说明（给 LLM 看的）：<http://localhost:3000/api/rules>

> 调试/演示选项：`SEED_ANSWER=画蛇添足 node server.js` 可让每局答案固定为指定成语。

## 游戏规则

1. 创建游戏时指定难度（`POST /api/game`，body 为 `{"difficulty":"easy"|"medium"|"hard"}`，缺省为 easy）。难度决定**答案池大小**：每局从全词库随机抽取指定数量的成语作为答案池，答案只可能来自本局答案池。

| 难度 | 答案池大小 | 说明 |
| --- | --- | --- |
| easy | 50 | 池子最小，最容易锁定答案 |
| medium | 100 | 中等 |
| hard | 150 | 池子最大，最难 |

2. 猜测**可以是全词库（343 个）中的任意四字成语**，不限于答案池；非法词请求被拒绝且不消耗次数。
3. 每次猜测返回逐字反馈：
   - `correct` —— 该字在答案中且位置正确（绿）
   - `present` —— 该字在答案中但位置不对（黄）
   - `absent` —— 该字不在答案中（灰）
4. 重复字按 Wordle 规则处理：答案中某字只出现一次时，猜测中多出来的同字只能得到一个 `present/correct`，其余为 `absent`。
5. 猜中即胜利；6 次用完未中即失败。游戏结束后 API 会揭示答案。
6. 计分：猜中的次数越少得分越高 —— 第 1 次猜中得 6 分，第 2 次 5 分……第 6 次 1 分；失败得 0 分。每局结束自动更新战绩统计。

## API 文档

所有接口返回 JSON（`charset=utf-8`），已开启 CORS（`Access-Control-Allow-Origin: *`）。
错误统一返回：`{ "error": "<code>", "message": "<说明>" }`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/rules` | 完整游戏规则（供 LLM 先读取） |
| GET | `/api/words` | 词库（所有可猜的词） |
| GET | `/api/stats` | 战绩统计（总局数/胜率/总分/最佳成绩/最近 20 局历史） |
| POST | `/api/game` | 创建新游戏（可选指定难度） |
| GET | `/api/game/:id` | 查询游戏状态 |
| POST | `/api/game/:id/guess` | 提交一次猜测 |

### 创建游戏

```
POST /api/game
Content-Type: application/json

{"difficulty": "medium"}
```

```json
201 Created
{
  "game": {
    "id": "3f9c1a2b",
    "difficulty": "medium",
    "poolSize": 100,
    "pool": ["画蛇添足", "一心一意", "...（共 100 个随机成语）"],
    "status": "playing",
    "maxGuesses": 6,
    "turn": 0,
    "guesses": [],
    "answer": undefined
  },
  "message": "游戏已创建（难度：中等，答案池 100 个成语），开始猜吧！"
}
```

> 游戏进行中不返回 `answer`（保密）；`pool`（本局答案池）始终可见，供 LLM 缩小搜索范围。
> 不传 `difficulty` 或空 body 时默认 `easy`。

### 提交猜测

```
POST /api/game/3f9c1a2b/guess
Content-Type: application/json

{"word": "画蛇添足"}
```

```json
200 OK
{
  "guess": {
    "word": "画蛇添足",
    "feedback": ["correct", "present", "absent", "absent"]
  },
  "game": {
    "id": "3f9c1a2b",
    "status": "playing",
    "maxGuesses": 6,
    "turn": 1,
    "guesses": [ { "word": "画蛇添足", "feedback": ["correct", "present", "absent", "absent"] } ]
  },
  "won": false,
  "gameOver": false,
  "message": "第 1/6 次猜测完成，继续推理。"
}
```

### 战绩统计

```
GET /api/stats
```

```json
200 OK
{
  "stats": {
    "totalGames": 3,
    "wins": 2,
    "losses": 1,
    "winRate": 0.667,
    "totalScore": 9,
    "bestScore": 6,
    "bestGame": { "id": "a1b2c3d4", "result": "won", "turns": 1, "score": 6, "answer": "画蛇添足", "finishedAt": "2026-08-06T06:00:00.000Z" },
    "history": [
      { "id": "a1b2c3d4", "result": "won", "turns": 1, "score": 6, "answer": "画蛇添足", "finishedAt": "2026-08-06T06:00:00.000Z" },
      { "id": "e5f6a7b8", "result": "lost", "turns": 6, "score": 0, "answer": "一心一意", "finishedAt": "2026-08-06T05:50:00.000Z" }
    ]
  }
}
```

> 统计持久化在 `wordle/data/stats.json`（重启服务不丢失），历史最多保留最近 20 局。

### 错误示例

```json
400  { "error": "invalid_difficulty", "message": "难度必须是 easy/medium/hard 之一，收到 \"expert\"" }
400  { "error": "invalid_word", "message": "\"你好\" 不是词库中的四字成语，可 GET /api/words 查看全部可用词" }
404  { "error": "game_not_found", "message": "游戏不存在或已过期（游戏在创建 2 小时后自动清理）" }
409  { "error": "game_over", "message": "游戏已结束（失败），答案为「画蛇添足」，请创建新游戏" }
400  { "error": "invalid_json", "message": "请求体必须是合法 JSON" }
```

## 给 LLM 使用的建议流程

```text
1. GET /api/rules       —— 读取规则与端点列表
2. GET /api/words       —— 查看全词库，掌握可猜的词
3. POST /api/game {"difficulty":"easy"} —— 创建一局，拿到 gameId 与答案池 pool
4. 结合 pool 缩小搜索范围，循环：POST /api/game/:id/guess {"word": "..."}
   根据返回的 feedback 推理，直到 won=true 或 gameOver=true
```

## 文件结构

```
wordle/
├── server.js          # HTTP 服务（API + 静态页面），零依赖
├── words.js           # 成语词库（340+ 个）与校验函数
├── stats.js           # 战绩统计模块（data/stats.json 持久化）
├── data/
│   └── stats.json     # 统计数据（首次游戏结束时自动生成）
├── public/
│   └── index.html     # 网页端（Wordle 风格棋盘 + 统计栏）
└── README.md
```

## 实现说明

- **反馈算法**（`evaluateGuess`）：两遍扫描 —— 先标 `correct` 并扣减该字计数，再按剩余计数标 `present`，正确处理重复字。
- **游戏存储**：内存 `Map`，创建 2 小时后自动清理（每 10 分钟一次），防止内存泄漏；战绩统计单独持久化到 `data/stats.json`。
- **静态服务**：仅服务 `public/` 目录内文件，做了路径穿越防护。
- **请求体限制**：64KB，非法 JSON 返回 400。
