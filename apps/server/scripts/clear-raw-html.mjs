#!/usr/bin/env node
/**
 * 清洗 `article.rawHtml`：把已入库的整页原始 HTML 置空并回收磁盘空间。
 *
 * 背景：整页原文约占文章数据一半体积，但只有「原始 HTML」调试页会看。
 * 采集端已改为默认不落库（设置 `article.keepRawHtml` 可开启，校验失败仍留诊断快照），
 * 这个脚本处理「历史数据」——置空后必须 VACUUM，否则 SQLite 只会把页标成空闲，文件不缩小。
 *
 * 用法：
 *   # 先看会清掉多少（不改数据）
 *   node apps/server/scripts/clear-raw-html.mjs --dry-run
 *
 *   # 备份 + 置空 + 回收空间
 *   node apps/server/scripts/clear-raw-html.mjs
 *
 *   # 指定库、跳过备份
 *   node apps/server/scripts/clear-raw-html.mjs --db database/new.db --no-backup
 *
 * 注意：VACUUM 需要独占锁。后端正在运行时可能拿不到锁，此时先停服务再执行。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../../..');
const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
const q = (p) => `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`;

function parseArgs(argv) {
  const out = {
    db: path.join(PROJECT_ROOT, 'database', 'webcrawler.db'),
    backupDir: path.join(PROJECT_ROOT, 'database', 'backup'),
    backup: true,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--db': out.db = argv[++i]; break;
      case '--backup-dir': out.backupDir = argv[++i]; break;
      case '--no-backup': out.backup = false; break;
      case '--dry-run': out.dryRun = true; break;
      default: throw new Error(`未知参数: ${a}`);
    }
  }
  return out;
}

const argv = parseArgs(process.argv.slice(2));
const dbFile = path.resolve(argv.db);

if (!existsSync(dbFile)) throw new Error(`数据库不存在: ${dbFile}`);

function stamp() {
  const d = new Date();
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 统计：有多少行带原文、原文总字节、数据库文件大小。 */
function stats(db) {
  const rows = db.prepare("select count(*) as n from article where rawHtml is not null and rawHtml <> ''").get().n;
  const bytes =
    db.prepare('select coalesce(sum(length(cast(rawHtml as blob))), 0) as b from article').get().b ?? 0;
  const total = db.prepare('select count(*) as n from article').get().n;
  return { rows, bytes, total };
}

const diskSize = () => statSync(dbFile).size;

const db = new DatabaseSync(dbFile);
db.exec('PRAGMA busy_timeout = 10000');

const before = stats(db);
const sizeBefore = diskSize();
console.log(`库文件   ${dbFile}`);
console.log(`体积     ${mb(sizeBefore)}   文章 ${before.total} 篇   带原文 ${before.rows} 篇（${mb(before.bytes)}）`);

if (before.rows === 0) {
  console.log('\n没有需要清洗的 rawHtml，退出。');
  db.close();
  process.exit(0);
}

if (argv.dryRun) {
  console.log('\n--dry-run：未修改数据。去掉该参数即可执行清洗。');
  db.close();
  process.exit(0);
}

// 1) 备份：VACUUM INTO 生成一致性快照（含 WAL 已提交内容），删错了还能从备份恢复
if (argv.backup) {
  mkdirSync(argv.backupDir, { recursive: true });
  const backupFile = path.join(argv.backupDir, `webcrawler-rawhtml-${stamp()}.db`);
  db.exec(`VACUUM INTO ${q(backupFile)}`);
  console.log(`[1/3] 已备份 -> ${backupFile}（${mb(statSync(backupFile).size)}）`);
} else {
  console.log('[1/3] 已跳过备份（--no-backup）');
}

// 2) 置空原文；只动 rawHtml，不动 content / detailStatus / extra
const updated = db.prepare('UPDATE article SET rawHtml = NULL WHERE rawHtml IS NOT NULL').run();
console.log(`[2/3] 已置空 ${updated.changes} 行 article.rawHtml（释放 ${mb(before.bytes)} 文本）`);

// 3) 回收空间：SQLite 删除大文本后页会进 freelist，文件不会自己变小
let vacuumed = true;
try {
  db.exec('VACUUM');
} catch (error) {
  vacuumed = false;
  const reason = error instanceof Error ? error.message : String(error);
  console.log(`[3/3] VACUUM 失败：${reason}`);
  console.log('      数据已置空，但空间未回收。请停止后端（或关闭占用该库的进程）后重试：');
  console.log(`      node apps/server/scripts/clear-raw-html.mjs --db "${dbFile}" --no-backup`);
}

const after = stats(db);
db.close();

const sizeAfter = diskSize();
console.log(`[3/3] ${vacuumed ? 'VACUUM 完成' : 'VACUUM 未完成'}   带原文 ${after.rows} 篇   库体积 ${mb(sizeAfter)}（原 ${mb(sizeBefore)}）`);

// 侧车文件提示：清洗后 WAL 可能还留着旧页
for (const suffix of ['-wal', '-shm']) {
  const p = dbFile + suffix;
  if (existsSync(p)) console.log(`      ${suffix} 仍在：${mb(statSync(p).size)}（后端重启或 checkpoint 后会回落）`);
}
