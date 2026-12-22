// scripts/archive.mjs
// 使い方: node scripts/archive.mjs "https://example.com/page"
//
// 指定されたURLを取得し、以下を記録する:
//   - URL
//   - 取得日時(UTC ISO8601)
//   - 保存したHTMLファイル(archives/配下)
//   - SHA-256ハッシュ(改ざん検証用)
//
// メタデータは archives/index.json に追記される。

import { writeFileSync, readFileSync, mkdirSync, existsSync } from "fs";
import { createHash } from "crypto";

const url = process.argv[2];

if (!url) {
  console.error("エラー: URLを指定してください。");
  console.error('例: node scripts/archive.mjs "https://example.com"');
  process.exit(1);
}

let parsedUrl;
try {
  parsedUrl = new URL(url);
} catch {
  console.error(`エラー: 不正なURLです: ${url}`);
  process.exit(1);
}

const now = new Date();
const fetchedAt = now.toISOString();

// ファイル名用のスラッグ (ホスト名+パスを安全な文字列に変換)
const rawSlug = (parsedUrl.hostname + parsedUrl.pathname)
  .replace(/[^a-zA-Z0-9._-]+/g, "-")
  .replace(/-+/g, "-")
  .replace(/^-|-$/g, "")
  .slice(0, 80);

const timestampForFile = fetchedAt.replace(/[:.]/g, "-");
const filename = `${timestampForFile}_${rawSlug || "page"}.html`;

mkdirSync("archives", { recursive: true });

// 既存の記録は取得前に読み込む。壊れていれば何も書かずに中止し、
// 過去の記録が上書きされるのを防ぐ。
const indexPath = "archives/index.json";
let records = [];
if (existsSync(indexPath)) {
  try {
    records = JSON.parse(readFileSync(indexPath, "utf-8"));
    if (!Array.isArray(records)) throw new Error("配列ではありません");
  } catch (e) {
    console.error(`エラー: ${indexPath} を読み込めません(${e.message})。中止します。`);
    process.exit(1);
  }
}

console.log(`取得中: ${url}`);

const res = await fetch(url, {
  redirect: "follow",
  headers: {
    "User-Agent":
      "Mozilla/5.0 (compatible; gyotaku-archiver/1.0; +https://github.com)",
  },
});

// 文字コードを判定してから読み込む(Shift_JIS / EUC-JP などの文字化け対策)
// 優先順: BOM → HTTPヘッダー → <meta> → UTF-8
const bytes = new Uint8Array(await res.arrayBuffer());

function detectCharset(bytes, contentType) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const fromHeader = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType || "");
  if (fromHeader) return fromHeader[1];
  const head = Buffer.from(bytes.subarray(0, 4096)).toString("latin1");
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  return fromMeta ? fromMeta[1] : "utf-8";
}

const charset = detectCharset(bytes, res.headers.get("content-type"));
let rawHtml;
try {
  rawHtml = new TextDecoder(charset).decode(bytes);
} catch {
  console.error(`エラー: 未対応の文字コードです: ${charset}`);
  process.exit(1);
}

// 保存後にドメインを移しても相対パス(CSS/JS/画像/リンク)が壊れないよう、
// <base href="..."> を挿入して基準URLを元サイトに固定する。
// これにより「保存データを開く」で見たときの見た目・リンク切れを大幅に減らせる。
const baseUrl = res.url || url; // リダイレクト後の最終URLを優先
const baseTag = `<base href="${baseUrl.replace(/"/g, "&quot;")}">`;

let html;
if (/<head[^>]*>/i.test(rawHtml)) {
  html = rawHtml.replace(/<head[^>]*>/i, (match) => `${match}\n${baseTag}`);
} else if (/<html[^>]*>/i.test(rawHtml)) {
  html = rawHtml.replace(/<html[^>]*>/i, (match) => `${match}\n<head>${baseTag}</head>`);
} else {
  html = `${baseTag}\n${rawHtml}`;
}

// 保存ページを開いたときにスクリプト等が実行されないようにする(CSP)。
// charset指定は、UTF-8で保存し直すため元の指定より前に置く。
const guard =
  `<meta charset="utf-8">\n` +
  `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'">`;
const doctype = /^\s*<!doctype[^>]*>/i;
html = doctype.test(html)
  ? html.replace(doctype, (m) => `${m}\n${guard}`)
  : `${guard}\n${html}`;

// ハッシュは実際に保存・公開する内容(タグ挿入後)に対して計算する。
// これにより「index.jsonのハッシュ」と「archives/配下の実ファイル」が常に一致し、
// 今後そのファイルが改ざんされていないかの検証に使える。
const sha256 = createHash("sha256").update(html, "utf-8").digest("hex");

writeFileSync(`archives/${filename}`, html, "utf-8");

records.unshift({
  url,
  fetchedAt,
  file: filename,
  sha256,
  httpStatus: res.status,
  charset, // 取得元の文字コード(保存はUTF-8)
  finalUrl: res.url !== url ? res.url : undefined,
  byteLength: Buffer.byteLength(html, "utf-8"),
  otsFile: `${filename}.ots`, // OpenTimestamps証明ファイル(刻印に成功していれば存在する)
});

writeFileSync(indexPath, JSON.stringify(records, null, 2) + "\n", "utf-8");

console.log("---");
console.log(`保存完了: archives/${filename}`);
console.log(`取得日時: ${fetchedAt}`);
console.log(`HTTPステータス: ${res.status}`);
console.log(`SHA-256: ${sha256}`);

// GitHub Actionsの後続ステップ(OpenTimestamps刻印)に、生成したファイル名を渡す
if (process.env.GITHUB_OUTPUT) {
  writeFileSync(process.env.GITHUB_OUTPUT, `filename=${filename}\n`, {
    flag: "a",
  });
}

if (!res.ok) {
  console.warn(
    `警告: HTTPステータスが${res.status}でした。取得内容がエラーページの可能性があります。`
  );
}
