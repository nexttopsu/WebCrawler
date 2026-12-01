#!/usr/bin/env node
/**
 * 导出给 Android 端内嵌/下载的精简 SQLite 快照。
 *
 * 解决的问题：
 *  1. WAL：只拷 .db 会丢掉 -wal 里未 checkpoint 的数据 -> 用 VACUUM INTO 生成一致性快照
 *  2. 只读打开：把 journal_mode 落回 DELETE，避免只读场景依赖 -shm/-wal 侧车文件
 *  3. 体积：article.rawHtml 占大头，可选置空
 *  4. 兼容：可选去掉 STRICT 关键字（Android 13 及以下系统 SQLite < 3.37 需要）
 *  5. 版本：写入 PRAGMA user_version，App 端好做版本比对
 *
 * 用法：
 *  node apps/server/scripts/export-android-db.mjs \
 *    --src database/webcrawler.db \
 *    --out dist/android-export.db \
 *    --drop-html --strip-strict --user-version 1
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = {
    src: 'database/webcrawler.db',
    out: 'dist/android-export.db',
    dropHtml: false,
    stripStrict: false,
    userVersion: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--src': out.src = argv[++i]; break;
      case '--out': out.out = argv[++i]; break;
      case '--drop-html': out.dropHtml = true; break;
      case '--strip-strict': out.stripStrict = true; break;
      case '--user-version': out.userVersion = Number(argv[++i]); break;
      default: throw new Error(`未知参数: ${a}`);
    }
  }
  return out;
}

const argv = parseArgs(process.argv.slice(2));
const src = path.resolve(argv.src);
const out = path.resolve(argv.out);
const work = out + '.work';
const q = (p) => `'${p.replace(/\\/g, '/').replace(/'/g, "''")}'`;
const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';

if (!existsSync(src)) throw new Error(`源库不存在: ${src}`);
mkdirSync(path.dirname(out), { recursive: true });
for (const f of [out, work, work + '-wal', work + '-shm', out + '-wal', out + '-shm']) {
  if (existsSync(f)) rmSync(f);
}

// 1) 一致性快照：VACUUM INTO 会把 WAL 里已提交的内容一并写入，且压掉空闲页
const sourceSize = statSync(src).size;
{
  const db = new DatabaseSync(src);
  const ok = db.prepare('PRAGMA quick_check(2)').get();
  db.exec(`VACUUM INTO ${q(work)}`);
  db.close();
  console.log(`[1/4] 快照完成  源库 ${mb(sourceSize)}  完整性 ${Object.values(ok)[0] || 'ok'}`);
}

// 2) 精简 + 可选降级
{
  const db = new DatabaseSync(work);
  const before = db.prepare('select count(*) as n from article').get().n;

  if (argv.dropHtml) {
    db.exec('UPDATE article SET rawHtml = NULL WHERE rawHtml IS NOT NULL');
  }

  if (argv.stripStrict) {
    // STRICT 只是建表选项，不影响页内存储格式；直接改写 schema 文本最安全
    const tables = db
      .prepare("select name from sqlite_master where type='table' and sql like '%STRICT%'")
      .all();
    db.exec('PRAGMA writable_schema = ON');
    const upd = db.prepare(
      "update sqlite_master set sql = replace(replace(sql, ' STRICT', ''), 'STRICT', '') " +
      "where type = 'table' and name = ?",
    );
    for (const t of tables) upd.run(t.name);
    db.exec('PRAGMA writable_schema = OFF');
    // 触发 schema 重载校验
    db.exec('PRAGMA schema_version = ' + (db.prepare('PRAGMA schema_version').get().schema_version + 1));
    db.exec('VACUUM');
    console.log(`[2/4] 已移除 STRICT 表 ${tables.length} 张`);
  }

  if (argv.dropHtml) console.log('[2/4] 已置空 article.rawHtml');
  if (!argv.dropHtml && !argv.stripStrict) console.log('[2/4] 跳过精简（未指定 --drop-html / --strip-strict）');

  // 3) 落回 DELETE 日志模式 + 版本号，再压一次
  if (Number.isInteger(argv.userVersion)) {
    db.exec(`PRAGMA user_version = ${argv.userVersion}`);
  }
  db.exec('PRAGMA journal_mode = DELETE');
  db.exec('VACUUM');
  db.close();

  const after = before;
  console.log(`[3/4] journal_mode=DELETE  user_version=${argv.userVersion ?? '未设置'}  article=${after}`);
}

// 4) 验证：只读打开、无侧车文件
{
  const db = new DatabaseSync(`file:${work}?mode=ro`, { readOnly: true });
  const n = db.prepare('select count(*) as n from article').get().n;
  const jm = db.prepare('PRAGMA journal_mode').get().journal_mode;
  const uv = db.prepare('PRAGMA user_version').get().user_version;
  const ok = Object.values(db.prepare('PRAGMA quick_check(2)').get())[0];
  db.close();

  const head = (await import('node:fs')).readFileSync(work).subarray(0, 100);
  const size = statSync(work).size;
  const sidecars = [work + '-wal', work + '-shm', out + '-wal', out + '-shm'].filter(existsSync);

  console.log(`[4/4] 验证  article=${n}  journal=${jm}(header ${head[18]}/${head[19]})  user_version=${uv}  quick_check=${ok}`);
  console.log(`      大小 ${mb(size)}（源库 ${mb(sourceSize)}，压缩比 ${((size / sourceSize) * 100).toFixed(0)}%）`);
  if (sidecars.length) throw new Error('检测到侧车文件，导出不干净: ' + sidecars.join(', '));
  if (head[18] !== 1) throw new Error('文件头仍为 WAL 模式，只读打开可能失败');
}

rmSync(out, { force: true });
renameSync(work, out);
rmSync(work + '-journal', { force: true });
console.log(`\n完成 -> ${out}`);
