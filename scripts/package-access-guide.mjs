// Run with Node.js and the system zip/unzip utilities. No dependency download,
// browser-side Markdown library or online service is needed to read the guide.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeOnly = process.argv.includes('--native');
const directVersion = '1.1.8';
const replyFile = 'docs/unified-chat-reply.md';
const output = nativeOnly ? path.join(root, 'dist', 'releases', directVersion) : path.join(root, 'dist');
const name = nativeOnly ? 'YwMatrix-' + directVersion + '-Native-Access' : 'YwMatrix-Agent-Access';
const pages = new Map([
    ['docs/agent-access.md', { title: '接入指南', html: 'index.html' }],
    ['docs/native-employee.md', { title: '自主通信', html: 'docs/native-employee.html' }],
    [replyFile, { title: '统一接单答复', html: 'docs/unified-chat-reply.html' }],
    ['docs/workbench-chat.md', { title: '单聊与互调', html: 'docs/workbench-chat.html' }],
    ['docs/agent-gateway-api.md', { title: '网关 API', html: 'docs/agent-gateway-api.html' }],
    ['docs/agent-local-transports.md', { title: '本地传输', html: 'docs/agent-local-transports.html' }],
    ['docs/agent-feature-api.md', { title: '功能 API', html: 'docs/agent-feature-api.html' }],
    ['docs/protocol.md', { title: '网关协议', html: 'docs/protocol.html' }],
    ['docs/local-agent-interface.md', { title: '本地接口规范', html: 'docs/local-agent-interface.html' }],
]);
const examples = ['examples/direct-agent.mjs', 'examples/native-employee.mjs', 'examples/stdio-agent.py', 'examples/http-agent.py', 'examples/ws-agent.mjs'];
if (nativeOnly) {
    pages.clear();
    pages.set('docs/native-quickstart.md', { title: '联调步骤', html: 'index.html' });
    pages.set(replyFile, { title: '统一接单答复', html: 'docs/unified-chat-reply.html' });
    pages.set('docs/native-employee.md', { title: '自主通信协议', html: 'docs/native-employee.html' });
    pages.set('docs/workbench-chat.md', { title: '单聊与互调', html: 'docs/workbench-chat.html' });
    pages.set('docs/agent-gateway-api.md', { title: '网关 API', html: 'docs/agent-gateway-api.html' });
    pages.set('docs/native-confirmation.md', { title: '1.1.6 实测记录', html: 'docs/native-confirmation.html' });
    examples.splice(2);
}
const files = new Map();
const sha = data => createHash('sha256').update(data).digest('hex');
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const relative = (from, to) => path.posix.relative(path.posix.dirname(from), to);
const resolve = (from, href) => path.posix.normalize(path.posix.join(path.posix.dirname(from), href));
const localLink = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;

function input(file) {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    // Fail closed if any selected document accidentally acquired a credential
    // or environment-specific setting. Never echo the matched value.
    if (/amk_[\w-]{24,}|eyJ[\w-]{10,}\.[\w-]+\.[\w-]+|-----BEGIN [^-\n]*PRIVATE KEY-----|(?:mysql|redis):\/\/|(?:https?|wss?):\/\/[^\s/]+@|\/Users\/[^/\s]+\/|\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/i.test(content)) {
        throw Error('Review private configuration or credentials in ' + file + ' before publishing.');
    }
    return content;
}

function offlineMarkdown(file) {
    // Source paths remain useful to developers with a checkout. Only the
    // explicitly selected files are shipped, so don't link to the rest.
    return input(file).replace(localLink, (original, label, href) => {
        const target = resolve(file, href.split('#')[0]);
        if (pages.has(target) || examples.includes(target)) return original;
        if (/^\w+:/.test(href)) return label;
        return label + '（源码仓库中的 \x60' + target + '\x60）';
    });
}

// Deliberately limited to the constructs in the packaged repository documents.
// All text, including code, is escaped. Generated links can only target the
// packaged documents and examples, with no scripts or third-party resources.
function render(file, markdown) {
    const page = pages.get(file);
    function inline(source) {
        return source.split(/(\x60[^\x60]+\x60|\[[^\]]+\]\([^)]+\)|\*\*.+?\*\*)/g).map(part => {
            if (part.length > 1 && part.startsWith('\x60') && part.endsWith('\x60')) {
                return '<code>' + escape(part.slice(1, -1)) + '</code>';
            }
            if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
                return '<strong>' + inline(part.slice(2, -2)) + '</strong>';
            }
            const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
            if (!link) return escape(part);
            const target = resolve(file, link[2].split('#')[0]);
            const dest = pages.get(target)?.html || (examples.includes(target) ? target : '');
            return dest ? '<a href="' + escape(relative(page.html, dest)) + '">' + escape(link[1]) + '</a>' : escape(link[1]);
        }).join('');
    }
    const rows = markdown.replaceAll('\r\n', '\n').split('\n');
    const body = [], toc = [];
    const cells = line => line.trim().slice(1, -1).match(/(?:\x60[^\x60]*\x60|\\\||[^|\x60])+/g)
        .map(cell => inline(cell.trim().replaceAll('\\|', '|')));
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row.trim()) continue;
        if (/^\s*\x60{3}/.test(row)) {
            const code = [];
            while (++i < rows.length && !/^\s*\x60{3}\s*$/.test(rows[i])) code.push(rows[i]);
            if (i === rows.length) throw Error('Unclosed code fence in ' + file);
            const format = row.trim().slice(3).trim();
            if (format === 'json' || format === 'jsonl') {
                const frames = format === 'json' ? [code.join('\n')] : code.filter(line => line.trim());
                for (const frame of frames) JSON.parse(frame);
            }
            body.push('<pre><code>' + escape(code.join('\n')) + '</code></pre>');
            continue;
        }
        const h = /^(#{1,6})\s+(.+)$/.exec(row);
        if (h) {
            const tag = 'h' + h[1].length;
            const id = 'section-' + i;
            if (tag === 'h2') toc.push('<a href="#' + id + '">' + inline(h[2]) + '</a>');
            body.push('<' + tag + ' id="' + id + '">' + inline(h[2]) + '</' + tag + '>');
            continue;
        }
        if (/^\|.*\|\s*$/.test(row) && /^\|[\s|:-]+\|\s*$/.test(rows[i + 1] || '')) {
            const header = cells(row);
            body.push('<div class="table"><table><thead><tr><th>' + header.join('</th><th>') + '</th></tr></thead><tbody>');
            i++;
            while (/^\|.*\|\s*$/.test(rows[i + 1] || '')) {
                body.push('<tr><td>' + cells(rows[++i]).join('</td><td>') + '</td></tr>');
            }
            body.push('</tbody></table></div>');
            continue;
        }
        const item = /^\s*(?:(\d+)\.|[-*])\s+(.+)$/.exec(row);
        if (item) {
            const tag = item[1] ? 'ol' : 'ul';
            body.push('<' + tag + (item[1] ? ' start="' + item[1] + '"' : '') + '><li>' + inline(item[2]) + '</li></' + tag + '>');
        } else if (/^>\s?/.test(row)) {
            body.push('<blockquote>' + inline(row.replace(/^>\s?/, '')) + '</blockquote>');
        } else if (/^-{3,}\s*$/.test(row)) body.push('<hr>');
        else body.push('<p>' + inline(row) + '</p>');
    }
    page.body = body.join('\n');
    page.contents = toc.join('');
    const nav = [...pages.values()].map(target => '<a href="' + relative(page.html, target.html) + '"' +
        (target === page ? ' aria-current="page"' : '') + '>' + target.title + '</a>').join('');
    const note = page.html !== 'index.html' ? '' : nativeOnly
        ? '<p class="notice">YwMatrix ' + directVersion + '　请先完整解压。每个实例使用自己的智能体凭证。示例使用 Node.js 24，无需安装 AgentClient 或 npm 依赖。</p>'
        : '<p class="notice">解压完整目录后，可在浏览器中离线阅读和搜索各页正文。直连示例可在解压目录中运行。提到 src/ 或 test/ 的命令需要项目源码和相应依赖。</p>';
    const sampleLinks = examples.map(sample => '<a href="' + relative(page.html, sample) + '" download>' + path.basename(sample) + '</a>').join('');
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'">' +
        '<title>YwMatrix ' + page.title + '</title><style>' + styles + '</style></head><body>' +
        '<header><nav aria-label="文档"><b>YwMatrix</b>' + nav + '</nav></header>' +
        '<div class="shell"><aside><b>本页目录</b>' + toc.join('') + '<a href="' + relative(page.html, file) +
        '">Markdown 原文</a><b>接入示例</b>' + sampleLinks + '</aside><main>' + note + page.body + '</main></div></body></html>\n';
}

const styles = `
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#192f2c;font:16px/1.8 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header{background:#0c5948;color:white}nav,.shell{max-width:1310px;margin:auto;padding:0 32px}
nav{display:flex;align-items:center;gap:8px 28px;flex-wrap:wrap;padding-block:15px}
nav b{font-size:22px;letter-spacing:-.5px;margin-right:15px}a{color:#066e59;text-underline-offset:4px}
nav a{color:#d0ede5;text-decoration:none}nav a[aria-current]{color:#fff;text-decoration:underline;text-decoration-thickness:2px}
.shell{display:grid;grid-template-columns:235px minmax(0,1fr);gap:52px;padding-block:34px}
aside{position:sticky;top:24px;max-height:calc(100vh - 50px);overflow:auto;align-self:start}
aside b,aside a{display:block;font-size:14px;line-height:1.6;padding:6px 0}aside a{text-decoration:none}aside a:hover{text-decoration:underline}
main{max-width:930px;overflow-wrap:anywhere;padding-bottom:20vh}h1,h2,h3,h4{color:#103b33;line-height:1.35;scroll-margin-top:22px}
h1{font-size:32px;margin:8px 0 18px}h2{font-size:24px;margin:42px 0 14px;border-bottom:1px solid #d8e5df;padding-bottom:10px}
h3{font-size:20px;margin:28px 0 12px}p,ul,ol{margin:10px 0}ol,ul{padding-left:25px}
code{font: .91em/1.65 ui-monospace,Consolas,monospace;background:#eef5f2;color:#135744;padding:2px 4px;border-radius:4px}
pre{overflow:auto;padding:18px;background:#102a2a;color:#edfbf8;border-radius:8px}pre code{padding:0;background:none;color:inherit}
blockquote,.notice{background:#f2f8f5;border-left:3px solid #13775c;padding:10px 16px;margin:0 0 16px}
.notice{color:#426258;font-size:14px}.table{overflow:auto;margin:14px 0}table{width:100%;border-collapse:collapse;font-size:15px}
td,th{vertical-align:top;border:1px solid #d9e6df;padding:9px 12px;text-align:left}th{background:#eff6f3}
@media(max-width:820px){nav,.shell{padding-inline:16px}.shell{display:block;padding-top:20px}aside{position:static;max-height:none;margin-bottom:24px}
aside a{display:inline-block;margin-right:16px}h1{font-size:26px}h2{font-size:21px}nav{gap:4px 14px}nav b{width:100%}table{min-width:550px}}
pre code{white-space:pre-wrap;overflow-wrap:anywhere}td code{overflow-wrap:anywhere}
article + article{margin-top:56px;border-top:2px solid #b5d4ce;padding-top:30px}
summary{cursor:pointer;color:#0c5948;font-weight:650}details{margin-bottom:12px}
@media print{header,aside{display:none}.shell{display:block;padding:0}main{padding:0}article+article{break-before:page}pre,pre code{background:white;color:black}}
`;

// A second, self-contained edition can be opened without extracting the ZIP.
// Keep the original IDs unique and turn sample downloads into readable source.
function standalone() {
    const chapter = target => (target.endsWith('.html') ? 'guide-' : 'example-') + path.posix.basename(target).split('.')[0];
    const nav = [], side = [], articles = [];
    for (const page of pages.values()) {
        const id = chapter(page.html);
        nav.push('<a href="#' + id + '">' + page.title + '</a>');
        const anchors = page.contents.replaceAll('href="#section-', 'href="#' + id + '-section-');
        side.push('<details' + (id === 'guide-index' ? ' open' : '') + '><summary>' + page.title + '</summary>' +
            '<a href="#' + id + '">本章开头</a>' + anchors + '</details>');
        const body = page.body.replaceAll('id="section-', 'id="' + id + '-section-')
            .replace(/href="([^"]+)"/g, (_, url) => 'href="#' + chapter(url) + '"');
        articles.push('<article id="' + id + '">' + body + '</article>');
    }
    side.push('<b>示例源码</b>');
    for (const file of examples) {
        const title = path.basename(file), id = chapter(file);
        side.push('<a href="#' + id + '">' + title + '</a>');
        articles.push('<article id="' + id + '"><h2>' + title + '</h2><pre><code>' +
            escape(files.get(file)) + '</code></pre></article>');
    }
    const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'">' +
        '<title>YwMatrix Agent 接入开发手册</title><style>' + styles + '</style></head><body>' +
        '<header><nav aria-label="文档"><b>YwMatrix</b>' + nav.join('') + '</nav></header>' +
        '<div class="shell"><aside>' + side.join('') + '</aside><main>' + articles.join('\n') + '</main></div></body></html>';
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
    const targets = new Set(ids);
    if (ids.length !== targets.size) throw Error('Duplicate HTML anchor');
    for (const [, target] of html.matchAll(/href="#([^"]+)"/g)) {
        if (!targets.has(target)) throw Error('Broken chapter link: ' + target);
    }
    return html;
}

// The forwarding copy must remain usable without the ZIP or its other files.
function standaloneReply() {
    const reply = pages.get(replyFile);
    const header = files.get(reply.html).split('<header>')[0];
    const body = reply.body.replace(/<a href="[^"]+">([^<]+)<\/a>/g, '$1');
    return header + '<header><nav><b>YwMatrix</b><span>' + directVersion + '　/　统一接单协议</span></nav></header>' +
        '<div class="shell"><aside><b>接入确认答复</b>' + reply.contents +
        '</aside><main>' + body + '</main></div></body></html>\n';
}

for (const [file, page] of pages) {
    const markdown = offlineMarkdown(file);
    files.set(file, markdown);
    files.set(page.html, render(file, markdown));
}
for (const file of examples) files.set(file, input(file));
for (const [file, html] of files) {
    if (!file.endsWith('.html')) continue;
    for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
        if (href.startsWith('#') ? !html.includes('id="' + href.slice(1) + '"') : !files.has(resolve(file, href))) {
            throw Error('Broken offline link in ' + file);
        }
    }
}
files.set('SHA256SUMS', [...files].map(([file, data]) => sha(data) + '  ' + file + '\n').join(''));
fs.mkdirSync(output, { recursive: true });
const singlePage = standalone();
const work = fs.mkdtempSync(path.join(output, '.access-'));
try {
    for (const [file, data] of files) {
        const dest = path.join(work, name, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, data);
    }
    const staged = path.join(work, name + '.zip');
    const archive = path.join(output, name + '.zip');
    execFileSync('zip', ['-qX', staged, ...[...files.keys()].map(file => name + '/' + file)], {
        cwd: work, env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    execFileSync('unzip', ['-tq', staged]);
    const digest = sha(fs.readFileSync(staged));
    fs.renameSync(staged, archive);
    fs.writeFileSync(path.join(output, name + '.html'), singlePage);
    if (nativeOnly) {
        const folder = path.join(root, 'dist', 'partner-communication');
        fs.mkdirSync(folder, {recursive:true});
        const reply = path.join(folder, 'YwMatrix-' + directVersion + '-接入确认答复');
        fs.writeFileSync(reply + '.md', files.get(replyFile).replace(localLink, '$1'));
        fs.writeFileSync(reply + '.html', standaloneReply());
    }
    fs.writeFileSync(archive + '.sha256', digest + '  ' + path.basename(archive) + '\n');
    console.log('Built', archive, files.size, 'files, SHA-256', digest);
} finally { fs.rmSync(work, { recursive: true, force: true }); }
