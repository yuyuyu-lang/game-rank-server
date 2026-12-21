const path = require('node:path');
const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const PORT = Number(process.env.DEPLOY_RUN_PORT || process.env.PORT || 3000);
const DB_PATH = process.env.SQLITE_DB_PATH || path.join(__dirname, 'scores.db');

// 打开 SQLite 数据库；文件不存在时会自动创建。
const db = new sqlite3.Database(DB_PATH);

// 将 sqlite3 的回调 API 转换为 Promise，便于统一处理异步流程和异常。
function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function onRun(error) {
      if (error) {
        reject(error);
        return;
      }
      resolve({ changes: this.changes, lastID: this.lastID });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(rows);
    });
  });
}

// 允许跨域访问，并限制请求体大小，避免异常的大请求。
app.use(cors());
app.use(express.json({ limit: '10kb' }));

// 保存昵称的最高分。
app.post('/saveScore', async (req, res, next) => {
  try {
    const { name, score } = req.body || {};
    const normalizedName = typeof name === 'string' ? name.trim() : '';

    if (!normalizedName) {
      return res.status(400).json({ error: 'name 必须是非空字符串' });
    }

    if (normalizedName.length > 50) {
      return res.status(400).json({ error: 'name 不能超过 50 个字符' });
    }

    if (typeof score !== 'number' || !Number.isFinite(score)) {
      return res.status(400).json({ error: 'score 必须是有效数字' });
    }

    const existing = await get('SELECT score FROM scores WHERE name = ?', [normalizedName]);

    // 原子写入避免并发请求造成唯一键冲突；WHERE 条件保证低分不会覆盖高分。
    const writeResult = await run(
      `INSERT INTO scores (name, score) VALUES (?, ?)
       ON CONFLICT(name) DO UPDATE SET
         score = excluded.score,
         updated_at = CURRENT_TIMESTAMP
       WHERE excluded.score > scores.score`,
      [normalizedName, score],
    );

    const status = writeResult.changes === 0
      ? 'unchanged'
      : existing
        ? 'updated'
        : 'created';
    const saved = await get('SELECT score FROM scores WHERE name = ?', [normalizedName]);

    return res.json({
      message: status === 'unchanged' ? '新分数未超过历史最高分，无需更新' : '成绩保存成功',
      status,
      data: { name: normalizedName, score: saved.score },
    });
  } catch (error) {
    return next(error);
  }
});

// 按分数从高到低返回前 10 条排行榜记录。
app.get('/getRank', async (req, res, next) => {
  try {
    const rows = await all(
      `SELECT id, name, score, updated_at
       FROM scores
       ORDER BY score DESC, updated_at ASC, id ASC
       LIMIT 10`,
    );
    return res.json(rows);
  } catch (error) {
    return next(error);
  }
});

// 处理 JSON 解析错误及其他未捕获的服务端错误。
app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ error: '请求体必须是有效的 JSON' });
  }

  console.error('服务器错误：', error);
  return res.status(500).json({ error: '服务器内部错误' });
});

let server;
let isShuttingDown = false;

function closeDatabase(exitCode) {
  db.close((error) => {
    if (error) {
      console.error('关闭数据库失败：', error);
      process.exit(1);
    }
    process.exit(exitCode);
  });
}

async function startServer() {
  try {
    // UNIQUE 约束确保同一个昵称只有一条排行榜记录。
    await run(`
      CREATE TABLE IF NOT EXISTS scores (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        score REAL NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    server = app.listen(PORT, () => {
      console.log(`成绩服务已启动：http://localhost:${PORT}`);
    });

    server.on('error', (error) => {
      console.error('服务启动失败：', error);
      closeDatabase(1);
    });
  } catch (error) {
    console.error('数据库初始化失败：', error);
    closeDatabase(1);
  }
}

// 先停止接收 HTTP 请求，再关闭数据库并退出进程。
function shutdown() {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  if (!server) {
    closeDatabase(0);
    return;
  }
  server.close(() => closeDatabase(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

startServer();
