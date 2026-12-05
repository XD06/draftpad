/*
 * Analyzes note sync conflicts into section-anchored, human-readable diff blocks
 * with inline token highlights and reconstructs merged markdown from per-block
 * user choices (local, remote, or both). Lazy-loaded only when conflicts arise.
 */

function normalizeEol(value) {
    return String(value ?? '').replace(/\r\n/g, '\n');
}

function computeLineDiffOps(baseLines, targetLines) {
    let prefix = 0;
    const minLen = Math.min(baseLines.length, targetLines.length);
    while (prefix < minLen && baseLines[prefix] === targetLines[prefix]) prefix += 1;

    let baseEnd = baseLines.length;
    let targetEnd = targetLines.length;
    while (baseEnd > prefix && targetEnd > prefix && baseLines[baseEnd - 1] === targetLines[targetEnd - 1]) {
        baseEnd -= 1;
        targetEnd -= 1;
    }

    const midBase = baseLines.slice(prefix, baseEnd);
    const midTarget = targetLines.slice(prefix, targetEnd);
    if (midBase.length === 0 && midTarget.length === 0) return [];

    const m = midBase.length;
    const n = midTarget.length;
    if (m * n > 2500000) {
        return [{ start: prefix, end: baseEnd, lines: midTarget }];
    }

    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
        const row = i * cols;
        const nextRow = (i + 1) * cols;
        const bLine = midBase[i];
        const weight = bLine.trim().length > 0 ? 4 : 1;
        for (let j = n - 1; j >= 0; j -= 1) {
            if (bLine === midTarget[j]) {
                dp[row + j] = dp[nextRow + j + 1] + weight;
            } else {
                const down = dp[nextRow + j];
                const right = dp[row + j + 1];
                dp[row + j] = down >= right ? down : right;
            }
        }
    }

    const ops = [];
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
        if (i < m && j < n && midBase[i] === midTarget[j]) {
            i += 1;
            j += 1;
            continue;
        }
        const opStart = prefix + i;
        const replacement = [];
        while (i < m || j < n) {
            if (i < m && j < n && midBase[i] === midTarget[j]) {
                // Avoid splitting a modified paragraph into "delete + separate insert"
                // when an extra blank line on one side has an equally good later match.
                if (midBase[i].trim().length === 0 && dp[i * cols + (j + 1)] === dp[i * cols + j]) {
                    replacement.push(midTarget[j]);
                    j += 1;
                    continue;
                }
                break;
            }
            const down = i < m ? dp[(i + 1) * cols + j] : -1;
            const right = j < n ? dp[i * cols + (j + 1)] : -1;
            const preferInsertBlank = down === right
                && i < m && j < n
                && midBase[i].trim().length > 0
                && midTarget[j].trim().length === 0;
            if (i < m && (j >= n || (down >= right && !preferInsertBlank))) {
                i += 1;
            } else {
                replacement.push(midTarget[j]);
                j += 1;
            }
        }
        ops.push({ start: opStart, end: prefix + i, lines: replacement });
    }
    return ops;
}

/**
 * Strips raw HTML wrappers, inline style noise, and heavy markdown markup so
 * users can scan which paragraph/todo/item conflicted without drowning in raw source.
 */
export function summarizeMarkdownLine(line = '') {
    let text = String(line ?? '');
    if (!text.trim()) return '（空行）';
    // Convert task checkboxes into unmistakable visual icons
    text = text.replace(/^(\s*)[-*+]\s+\[x\]\s+/i, '$1☑ ');
    text = text.replace(/^(\s*)[-*+]\s+\[~\]\s+/i, '$1◐ ');
    text = text.replace(/^(\s*)[-*+]\s+\[\s\]\s+/i, '$1☐ ');
    // Strip embedded <svg>...</svg> payloads into a clean badge
    text = text.replace(/<svg\b[\s\S]*?<\/svg>/gi, '[图标]');
    // Keep annotation label text while dropping noisy inline styles
    text = text.replace(/<sub\b[^>]*data-note-label[^>]*>([\s\S]*?)<\/sub>/gi, ' $1');
    // Unwrap formatting tags (<mark>, <span>, <center>, etc.)
    text = text.replace(/<\/?[a-z][^>]*>/gi, '');
    // Simplify markdown image/link syntax
    text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `[图片: ${alt}]` : '[图片]'));
    text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
    // Strip leading heading hashes / quote markers neatly
    text = text.replace(/^#{1,6}\s+/, '§ ');
    text = text.replace(/^>\s*/, '「引」');
    return text.replace(/\s+/g, ' ').trim() || '（空行）';
}

function findNearestHeading(lines, lineIndex) {
    const start = Math.min(Math.max(0, lineIndex), lines.length - 1);
    for (let i = start; i >= 0; i -= 1) {
        const line = String(lines[i] || '').trim();
        const match = /^#{1,6}\s+(.+)$/.exec(line);
        if (match) {
            const clean = summarizeMarkdownLine(match[1]).replace(/^§\s*/, '');
            if (clean && clean !== '（空行）') return clean;
        }
    }
    return '文首区域';
}

function tokenizeInline(text) {
    // Split into CJK single chars, Latin/number words, whitespace, or punctuation
    return String(text || '').match(/[\u4e00-\u9fff]|[A-Za-z0-9_]+|\s+|[^\s]/g) || [];
}

/**
 * Computes inline token diff between two readable texts so the exact changed
 * characters/words inside a conflicting paragraph stand out immediately.
 */
export function computeInlineTokenDiff(localText, remoteText) {
    const a = tokenizeInline(localText);
    const b = tokenizeInline(remoteText);
    if (a.length === 0 && b.length === 0) {
        return { localParts: [], remoteParts: [] };
    }
    if (a.length * b.length > 90000) {
        return {
            localParts: a.length ? [{ type: 'del', text: localText }] : [],
            remoteParts: b.length ? [{ type: 'ins', text: remoteText }] : []
        };
    }

    const m = a.length;
    const n = b.length;
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i -= 1) {
        const row = i * cols;
        const nextRow = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j -= 1) {
            if (a[i] === b[j]) dp[row + j] = dp[nextRow + j + 1] + 1;
            else {
                const down = dp[nextRow + j];
                const right = dp[row + j + 1];
                dp[row + j] = down >= right ? down : right;
            }
        }
    }

    const localParts = [];
    const remoteParts = [];
    const pushPart = (list, type, token) => {
        const last = list[list.length - 1];
        if (last && last.type === type) last.text += token;
        else list.push({ type, text: token });
    };

    let i = 0;
    let j = 0;
    while (i < m || j < n) {
        if (i < m && j < n && a[i] === b[j]) {
            pushPart(localParts, 'eq', a[i]);
            pushPart(remoteParts, 'eq', b[j]);
            i += 1;
            j += 1;
        } else if (i < m && (j >= n || dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)])) {
            pushPart(localParts, 'del', a[i]);
            i += 1;
        } else {
            pushPart(remoteParts, 'ins', b[j]);
            j += 1;
        }
    }
    return { localParts, remoteParts };
}

function describeChangeKind(baseLines, localLines, remoteLines) {
    const baseText = baseLines.join('\n').trim();
    const localText = localLines.join('\n').trim();
    const remoteText = remoteLines.join('\n').trim();
    if (!localText && remoteText) return '本机删除了此段，远端保留或修改了内容';
    if (localText && !remoteText) return '本机新增或保留了此段，远端已删除';
    if (!baseText && localText && remoteText) return '两端在同一位置各自新增了不同内容';
    return '两端修改了同一段内容';
}

function summarizeBlockLines(lines) {
    if (!Array.isArray(lines) || lines.length === 0) return '';
    const nonBlank = lines.filter(line => String(line ?? '').trim().length > 0);
    const displayLines = nonBlank.length > 0 ? nonBlank : lines;
    return displayLines.map(summarizeMarkdownLine).join('\n');
}

function findNearestContextLine(lines, startIndex, direction, maxScan = 3) {
    for (let step = 0; step < maxScan; step += 1) {
        const idx = startIndex + direction * step;
        if (idx < 0 || idx >= lines.length) return '';
        const raw = String(lines[idx] ?? '');
        if (raw.trim().length > 0) return summarizeMarkdownLine(raw);
    }
    return '';
}

function buildConflictBlock({ id, referenceLines, startLineIndex, baseLines, localLines, remoteLines }) {
    const heading = findNearestHeading(referenceLines, startLineIndex);
    const rawContextBefore = findNearestContextLine(referenceLines, startLineIndex - 1, -1);
    const contextBefore = heading && rawContextBefore === `§ ${heading}` ? '' : rawContextBefore;
    const afterIdx = startLineIndex + Math.max(baseLines.length, 1);
    const contextAfter = findNearestContextLine(referenceLines, afterIdx, 1);
    const localSummary = summarizeBlockLines(localLines);
    const remoteSummary = summarizeBlockLines(remoteLines);
    const inlineDiff = computeInlineTokenDiff(localSummary, remoteSummary);

    return {
        kind: 'conflict',
        id,
        heading,
        lineNumber: startLineIndex + 1,
        changeHint: describeChangeKind(baseLines, localLines, remoteLines),
        contextBefore,
        contextAfter,
        baseLines,
        localLines,
        remoteLines,
        localRaw: localLines.join('\n'),
        remoteRaw: remoteLines.join('\n'),
        localSummary,
        remoteSummary,
        inlineDiff
    };
}

function formatVersionGap(localVersion, remoteVersion) {
    const lv = Number(localVersion);
    const rv = Number(remoteVersion);
    if (Number.isFinite(lv) && Number.isFinite(rv) && rv > lv) {
        return `本机停留在 v${lv}，远端已更新至 v${rv}（相差 ${rv - lv} 个版本）`;
    }
    if (Number.isFinite(lv) && Number.isFinite(rv)) {
        return `本机 v${lv}，远端 v${rv}`;
    }
    return '两端版本存在分歧';
}

export function analyzeNoteConflict({
    base = null,
    local = '',
    remote = '',
    localVersion = null,
    remoteVersion = null,
    reason = ''
} = {}) {
    const normLocal = normalizeEol(local);
    const normRemote = normalizeEol(remote);
    const versionDesc = formatVersionGap(localVersion, remoteVersion);

    if (normLocal === normRemote) {
        return {
            mode: 'identical',
            versionDesc,
            reasonText: `${versionDesc}，但正文内容实际完全一致，无需人工挑选，可直接一键同步。`,
            autoMergedCount: 0,
            conflicts: [],
            segments: [{ kind: 'same', lines: normRemote.split('\n') }]
        };
    }

    const hasBase = typeof base === 'string';
    if (!hasBase) {
        const localLines = normLocal.split('\n');
        const remoteLines = normRemote.split('\n');
        const ops = computeLineDiffOps(localLines, remoteLines);
        const segments = [];
        const conflicts = [];
        let cursor = 0;
        let idx = 0;
        for (const op of ops) {
            if (op.start > cursor) {
                segments.push({ kind: 'same', lines: localLines.slice(cursor, op.start) });
            }
            idx += 1;
            const block = buildConflictBlock({
                id: `conflict-${idx}`,
                referenceLines: localLines,
                startLineIndex: op.start,
                baseLines: [],
                localLines: localLines.slice(op.start, op.end),
                remoteLines: op.lines
            });
            segments.push(block);
            conflicts.push(block);
            cursor = op.end;
        }
        if (cursor < localLines.length) {
            segments.push({ kind: 'same', lines: localLines.slice(cursor) });
        }
        return {
            mode: 'two_way',
            versionDesc,
            reasonText: `${versionDesc}（本地缺少共同基线），已定位出 ${conflicts.length} 处差异段落，其余内容完全相同。请逐块选择保留哪一端后保存。`,
            autoMergedCount: 0,
            conflicts,
            segments
        };
    }

    const normBase = normalizeEol(base);
    const baseLines = normBase.split('\n');
    const localLines = normLocal.split('\n');
    const remoteLines = normRemote.split('\n');
    const localOps = computeLineDiffOps(baseLines, localLines);
    const remoteOps = computeLineDiffOps(baseLines, remoteLines);

    const segments = [];
    const conflicts = [];
    let autoMergedCount = 0;
    let cursor = 0;
    let li = 0;
    let ri = 0;
    let conflictIndex = 0;

    while (li < localOps.length || ri < remoteOps.length) {
        const lOp = localOps[li] || null;
        const rOp = remoteOps[ri] || null;

        if (lOp && (!rOp || (lOp.end < rOp.start || (lOp.end === rOp.start && !(lOp.start === lOp.end && rOp.start === rOp.end && lOp.start === rOp.start) && lOp.start < rOp.start)))) {
            if (lOp.start > cursor) segments.push({ kind: 'same', lines: baseLines.slice(cursor, lOp.start) });
            segments.push({ kind: 'auto_local', lines: lOp.lines });
            autoMergedCount += 1;
            cursor = lOp.end;
            li += 1;
            continue;
        }
        if (rOp && (!lOp || (rOp.end < lOp.start || (rOp.end === lOp.start && !(lOp.start === lOp.end && rOp.start === rOp.end && lOp.start === rOp.start) && rOp.start < lOp.start)))) {
            if (rOp.start > cursor) segments.push({ kind: 'same', lines: baseLines.slice(cursor, rOp.start) });
            segments.push({ kind: 'auto_remote', lines: rOp.lines });
            autoMergedCount += 1;
            cursor = rOp.end;
            ri += 1;
            continue;
        }

        let clusterStart = Math.min(lOp.start, rOp.start);
        let clusterEnd = Math.max(lOp.end, rOp.end);
        const clusterLocal = [];
        const clusterRemote = [];
        let grew = true;
        while (grew) {
            grew = false;
            while (li < localOps.length && (
                localOps[li].start < clusterEnd
                || (localOps[li].start === clusterEnd && (localOps[li].start === localOps[li].end || clusterStart === clusterEnd))
            )) {
                const op = localOps[li++];
                clusterLocal.push(op);
                if (op.end > clusterEnd) {
                    clusterEnd = op.end;
                    grew = true;
                }
            }
            while (ri < remoteOps.length && (
                remoteOps[ri].start < clusterEnd
                || (remoteOps[ri].start === clusterEnd && (remoteOps[ri].start === remoteOps[ri].end || clusterStart === clusterEnd))
            )) {
                const op = remoteOps[ri++];
                clusterRemote.push(op);
                if (op.end > clusterEnd) {
                    clusterEnd = op.end;
                    grew = true;
                }
            }
        }

        const applyCluster = (ops) => {
            const out = [];
            let c = clusterStart;
            for (const op of ops) {
                while (c < op.start) out.push(baseLines[c++]);
                out.push(...op.lines);
                c = op.end;
            }
            while (c < clusterEnd) out.push(baseLines[c++]);
            return out;
        };

        const localCluster = applyCluster(clusterLocal);
        const remoteCluster = applyCluster(clusterRemote);
        if (clusterStart > cursor) segments.push({ kind: 'same', lines: baseLines.slice(cursor, clusterStart) });

        const sameResult = localCluster.length === remoteCluster.length
            && localCluster.every((line, idx) => line === remoteCluster[idx]);
        if (sameResult) {
            segments.push({ kind: 'auto_both_same', lines: localCluster });
            autoMergedCount += 1;
        } else {
            conflictIndex += 1;
            const block = buildConflictBlock({
                id: `conflict-${conflictIndex}`,
                referenceLines: baseLines,
                startLineIndex: clusterStart,
                baseLines: baseLines.slice(clusterStart, clusterEnd),
                localLines: localCluster,
                remoteLines: remoteCluster
            });
            segments.push(block);
            conflicts.push(block);
        }
        cursor = clusterEnd;
    }

    if (cursor < baseLines.length) {
        segments.push({ kind: 'same', lines: baseLines.slice(cursor) });
    }

    const autoPart = autoMergedCount > 0 ? `；其余 ${autoMergedCount} 处不重叠改动已自动对齐` : '';
    const reasonText = conflicts.length === 0
        ? `${versionDesc}，全部 ${autoMergedCount} 处改动互不重叠，可直接一键自动合并并保存。`
        : `${versionDesc}，两端同时改动了以下 ${conflicts.length} 处内容${autoPart}。逐块选择保留方案后点击保存即可完成合并。`;

    return {
        mode: 'three_way',
        versionDesc,
        reason,
        reasonText,
        autoMergedCount,
        conflicts,
        segments
    };
}

export function buildResolvedContent(analysis, choices = {}) {
    if (!analysis || !Array.isArray(analysis.segments)) return '';
    const lines = [];
    for (const seg of analysis.segments) {
        if (seg.kind !== 'conflict') {
            lines.push(...seg.lines);
            continue;
        }
        const pick = choices[seg.id] || 'remote';
        if (pick === 'local') {
            lines.push(...seg.localLines);
        } else if (pick === 'both') {
            lines.push(...seg.localLines);
            lines.push(...seg.remoteLines);
        } else {
            lines.push(...seg.remoteLines);
        }
    }
    return lines.join('\n');
}
