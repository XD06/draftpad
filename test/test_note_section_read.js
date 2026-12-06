const assert = require('assert');
const { buildOutline, buildDetailedOutline, readSection } = require('../scripts/note-edits');

function run() {
    const sample = [
        '# 项目总览',
        '',
        '顶层简介段落。',
        '- [ ] 顶层待办一',
        '- [x] 顶层已完成',
        '',
        '## 架构设计',
        '架构正文。',
        '```markdown',
        '## 围栏内的假标题',
        '- [ ] 围栏内的假待办',
        '```',
        '- [ ] 设计待办 A',
        '- [x] 设计完成 B',
        '',
        '### 存储子节',
        'Local 与 S3 统一出口。',
        '',
        '## 运维清单',
        '上线前检查项。'
    ].join('\n');

    // 1. Fenced fake headings & fake todos must be ignored
    const outline = buildOutline(sample);
    assert.deepStrictEqual(
        outline.map(h => h.text),
        ['项目总览', '架构设计', '存储子节', '运维清单']
    );

    // 2. Detailed outline stats + keypoint counts
    const detailed = buildDetailedOutline(sample, [
        { id: 'kp_1', sectionSlug: '架构设计' },
        { id: 'kp_2', sectionSlug: '架构设计' },
        { id: 'kp_3', sectionSlug: '存储子节' }
    ]);
    assert.strictEqual(detailed.length, 4);
    const arch = detailed.find(h => h.text === '架构设计');
    assert.strictEqual(arch.todoOpenCount, 1, 'fenced fake todo must not be counted');
    assert.strictEqual(arch.todoDoneCount, 1);
    assert.strictEqual(arch.keypointCount, 2);
    assert.ok(arch.chars > 0);

    // 3. readSection without children stops before ### 存储子节
    const archOnly = readSection(sample, '架构设计', { includeChildren: false });
    assert.strictEqual(archOnly.ok, true);
    assert.ok(archOnly.content.includes('架构正文。'));
    assert.ok(!archOnly.content.includes('Local 与 S3 统一出口。'), 'includeChildren=false must stop before child heading');

    // 4. readSection with includeChildren=true includes ### 存储子节 but stops before ## 运维清单
    const archWithChildren = readSection(sample, '架构设计', { includeChildren: true });
    assert.strictEqual(archWithChildren.ok, true);
    assert.ok(archWithChildren.content.includes('### 存储子节'));
    assert.ok(archWithChildren.content.includes('Local 与 S3 统一出口。'));
    assert.ok(!archWithChildren.content.includes('上线前检查项。'), 'includeChildren=true must stop before sibling heading');

    // 5. Missing section returns self-healing outline
    const missing = readSection(sample, 'nonexistent-slug');
    assert.strictEqual(missing.ok, false);
    assert.strictEqual(missing.errorCode, 'section_not_found');
    assert.ok(Array.isArray(missing.outline) && missing.outline.length === 4);

    // 6. Ambiguous heading text (distinct from slug) returns ambiguous_section + outline
    const dupDoc = '# A\n\n## 重复 标题\n一\n\n## 重复 标题\n二';
    const ambig = readSection(dupDoc, '重复 标题');
    assert.strictEqual(ambig.ok, false);
    assert.strictEqual(ambig.errorCode, 'ambiguous_section');
    assert.strictEqual(ambig.matchCount, 2);
    const bySlug = readSection(dupDoc, '重复-标题-1');
    assert.strictEqual(bySlug.ok, true);
    assert.ok(bySlug.content.includes('二'));

    console.log('test_note_section_read: PASS');
}

run();
