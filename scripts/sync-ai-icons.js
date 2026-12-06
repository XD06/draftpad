/**
 * 从已安装的 @lobehub/icons-static-svg 同步精选 AI 品牌/模型/Agent/服务 SVG 至本地静态目录。
 * 保证 DumbPad 离线 PWA 零外链请求，并保留上游 MIT 许可证声明文件。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'node_modules', '@lobehub', 'icons-static-svg', 'icons');
const PKG_LICENSE = path.join(ROOT, 'node_modules', '@lobehub', 'icons-static-svg', 'LICENSE');
const OUT_DIR = path.join(ROOT, 'public', 'Assets', 'ai-icons');

const CURATED_ICONS = [
    'antigravity-color.svg',
    'anthropic.svg',
    'baai.svg',
    'bytedance-color.svg',
    'claude-color.svg',
    'claudecode-color.svg',
    'cline.svg',
    'cohere-color.svg',
    'copilot-color.svg',
    'cursor.svg',
    'deepseek-color.svg',
    'devin-color.svg',
    'dify-color.svg',
    'doubao-color.svg',
    'gemini-color.svg',
    'geminicli-color.svg',
    'github.svg',
    'githubcopilot.svg',
    'google-color.svg',
    'grok.svg',
    'groq.svg',
    'huggingface-color.svg',
    'kimi-color.svg',
    'mcp.svg',
    'meta-color.svg',
    'microsoft-color.svg',
    'minimax-color.svg',
    'mistral-color.svg',
    'moonshot.svg',
    'notion.svg',
    'ollama.svg',
    'openai.svg',
    'openrouter-color.svg',
    'perplexity-color.svg',
    'qwen-color.svg',
    'siliconcloud-color.svg',
    'windsurf.svg',
    'xai.svg',
    'zhipu-color.svg'
];

function main() {
    if (!fs.existsSync(SRC_DIR)) {
        throw new Error(`Missing ${SRC_DIR}. Run npm install first.`);
    }
    fs.mkdirSync(OUT_DIR, { recursive: true });

    let copied = 0;
    for (const file of CURATED_ICONS) {
        const src = path.join(SRC_DIR, file);
        if (!fs.existsSync(src)) {
            throw new Error(`Expected icon missing in @lobehub/icons-static-svg: ${file}`);
        }
        fs.copyFileSync(src, path.join(OUT_DIR, file));
        copied += 1;
    }

    if (fs.existsSync(PKG_LICENSE)) {
        fs.copyFileSync(PKG_LICENSE, path.join(OUT_DIR, 'LICENSE.txt'));
    } else {
        fs.writeFileSync(
            path.join(OUT_DIR, 'LICENSE.txt'),
            'Icons sourced from @lobehub/icons-static-svg (MIT License, https://github.com/lobehub/lobe-icons).\n',
            'utf8'
        );
    }

    console.log(`Synced ${copied} LobeHub AI brand/model icons to public/Assets/ai-icons/`);
}

main();
