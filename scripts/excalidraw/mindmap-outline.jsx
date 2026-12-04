/**
 * Stage 0 双向大纲抽屉组件（MindmapOutlineDrawer）：
 * 支持大纲列表文本与画布导图节点实时双向同步、Tab 缩进 / Shift+Tab 提升 / Enter 同级、
 * 以及 5 种导图布局与 6 套配色模板一键无损切换；仅在开启时渲染，桌面端默认零入侵。
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  MINDMAP_LAYOUTS,
  MINDMAP_THEMES,
  addChildNode,
  addSiblingNode,
  deleteTreeNode,
  findTreeNode,
  flattenMindmapTree,
  getMindmapTheme,
  indentTreeNode,
  outdentTreeNode,
  updateNodeText,
} from './mindmap-suite.js';
import './mindmap-outline.css';

export function MindmapOutlineDrawer({
  open = false,
  formFactor = 'desktop',
  theme = 'light',
  tree = null,
  layout = 'mindmap',
  mindmapTheme = 'vibrant',
  selectedNodeId = null,
  onClose,
  onSelectLayout,
  onSelectTheme,
  onTreeChange,
  onCreateMindmap,
}) {
  const [activeId, setActiveId] = useState(null);
  const [draftTexts, setDraftTexts] = useState({});
  const composingRef = useRef(new Set());
  const pendingFocusRef = useRef(null);
  const inputRefs = useRef(new Map());
  const backdropPointerDownRef = useRef(false);
  const openedAtRef = useRef(0);

  useEffect(() => {
    if (open) {
      openedAtRef.current = performance.now();
      backdropPointerDownRef.current = false;
    }
  }, [open]);

  const rows = tree ? flattenMindmapTree(tree) : [];
  const resolvedActiveId = (activeId && rows.some((r) => r.id === activeId))
    ? activeId
    : (selectedNodeId && rows.some((r) => r.id === selectedNodeId) ? selectedNodeId : (tree?.id || null));

  useEffect(() => {
    if (selectedNodeId && rows.some((r) => r.id === selectedNodeId)) {
      setActiveId(selectedNodeId);
    }
  }, [selectedNodeId]);

  useEffect(() => {
    if (!open) return;
    setDraftTexts((prev) => {
      const next = {};
      for (const row of rows) {
        if (composingRef.current.has(row.id) && typeof prev[row.id] === 'string') {
          next[row.id] = prev[row.id];
        } else {
          next[row.id] = row.text;
        }
      }
      return next;
    });
  }, [open, tree]);

  useEffect(() => {
    if (!open || !pendingFocusRef.current) return;
    const focusId = pendingFocusRef.current;
    pendingFocusRef.current = null;
    const el = inputRefs.current.get(focusId);
    if (el) {
      el.focus();
      el.select?.();
    }
  });

  if (!open) return null;

  const palette = getMindmapTheme(mindmapTheme);
  const activeFound = resolvedActiveId && tree ? findTreeNode(tree, resolvedActiveId) : null;
  const canIndent = Boolean(
    activeFound
    && activeFound.parent
    && activeFound.parent.children.findIndex((c) => c.id === resolvedActiveId) > 0
  );
  const canOutdent = Boolean(activeFound && activeFound.depth >= 2);
  const canDelete = Boolean(activeFound && activeFound.depth >= 1);

  const commitTree = (nextTree, focusId = null) => {
    if (focusId) {
      pendingFocusRef.current = focusId;
      setActiveId(focusId);
    }
    onTreeChange?.(nextTree, focusId || resolvedActiveId);
  };

  const handleInputChange = (rowId, val, isComposing = false) => {
    setDraftTexts((prev) => ({ ...prev, [rowId]: val }));
    if (isComposing || composingRef.current.has(rowId) || !tree) return;
    commitTree(updateNodeText(tree, rowId, val));
  };

  const handleAddChild = () => {
    if (!tree) return;
    const targetId = resolvedActiveId || tree.id;
    const res = addChildNode(tree, targetId, { text: '子主题' });
    commitTree(res.tree, res.newNodeId);
  };

  const handleAddSibling = () => {
    if (!tree) return;
    const targetId = resolvedActiveId || tree.id;
    const res = addSiblingNode(tree, targetId, { text: '同级主题' });
    commitTree(res.tree, res.newNodeId);
  };

  const handleIndent = () => {
    if (!tree || !canIndent) return;
    commitTree(indentTreeNode(tree, resolvedActiveId), resolvedActiveId);
  };

  const handleOutdent = () => {
    if (!tree || !canOutdent) return;
    commitTree(outdentTreeNode(tree, resolvedActiveId), resolvedActiveId);
  };

  const handleDelete = () => {
    if (!tree || !canDelete) return;
    const rowIdx = rows.findIndex((r) => r.id === resolvedActiveId);
    const fallbackId = rows[Math.max(0, rowIdx - 1)]?.id || tree.id;
    commitTree(deleteTreeNode(tree, resolvedActiveId), fallbackId);
  };

  const handleInputKeyDown = (row, event) => {
    event.stopPropagation();
    if (composingRef.current.has(row.id) || event.nativeEvent?.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (row.depth === 0) {
        const res = addChildNode(tree, row.id, { text: '子主题' });
        commitTree(res.tree, res.newNodeId);
      } else {
        const res = addSiblingNode(tree, row.id, { text: '同级主题' });
        commitTree(res.tree, res.newNodeId);
      }
    } else if (event.key === 'Tab') {
      event.preventDefault();
      if (event.shiftKey) {
        if (row.depth >= 2) commitTree(outdentTreeNode(tree, row.id), row.id);
      } else {
        commitTree(indentTreeNode(tree, row.id), row.id);
      }
    } else if (event.key === 'Backspace' && !(draftTexts[row.id] ?? row.text) && row.depth >= 1) {
      event.preventDefault();
      const idx = rows.findIndex((r) => r.id === row.id);
      const prevId = rows[Math.max(0, idx - 1)]?.id || tree.id;
      commitTree(deleteTreeNode(tree, row.id), prevId);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      onClose?.();
    }
  };

  return (
    <>
      <div
        className="dp-outline-backdrop"
        data-testid="mindmap-outline-backdrop"
        onPointerDown={() => {
          backdropPointerDownRef.current = true;
        }}
        onClick={(e) => {
          e.stopPropagation();
          const armed = backdropPointerDownRef.current;
          backdropPointerDownRef.current = false;
          if (!armed && performance.now() - openedAtRef.current < 450) return;
          onClose?.();
        }}
        aria-hidden="true"
      />
      <aside
        className="dp-outline-drawer"
        data-testid="mindmap-outline-drawer"
        data-form-factor={formFactor}
        data-theme={theme === 'dark' ? 'dark' : 'light'}
        role="dialog"
        aria-label="思维导图大纲"
        onKeyDown={(e) => e.stopPropagation()}
        onKeyUp={(e) => e.stopPropagation()}
      >
        <div className="dp-outline-header">
          <div className="dp-outline-title-group">
            <h3 className="dp-outline-title">导图与大纲</h3>
            <span className="dp-outline-badge">{tree ? `${rows.length} 节点` : '新建'}</span>
          </div>
          <button
            type="button"
            className="dp-outline-close"
            data-testid="outline-close"
            aria-label="关闭大纲"
            onClick={() => onClose?.()}
          >
            ✕
          </button>
        </div>

        <div className="dp-outline-controls">
          <div>
            <div className="dp-outline-row-label">布局结构</div>
            <div className="dp-outline-layouts" role="group" aria-label="导图布局">
              {MINDMAP_LAYOUTS.map((item) => {
                const isActive = layout === item.key && Boolean(tree);
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`dp-outline-chip${isActive ? ' is-active' : ''}`}
                    data-testid={`outline-layout-${item.key}`}
                    onClick={() => (tree ? onSelectLayout?.(item.key) : onCreateMindmap?.(item.key))}
                  >
                    {item.name}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <div className="dp-outline-row-label">配色模板</div>
            <div className="dp-outline-themes" role="group" aria-label="配色模板">
              {MINDMAP_THEMES.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`dp-outline-theme-btn${mindmapTheme === item.key ? ' is-active' : ''}`}
                  data-testid={`outline-theme-${item.key}`}
                  onClick={() => onSelectTheme?.(item.key)}
                >
                  <span className="dp-outline-dots" aria-hidden="true">
                    {item.swatches.map((hex, idx) => (
                      <i key={idx} style={{ backgroundColor: hex }} />
                    ))}
                  </span>
                  <span>{item.name}</span>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="dp-outline-body">
          {!tree ? (
            <div className="dp-outline-empty">
              <div>当前画布暂无导图，选一种结构立即生成：</div>
              <div className="dp-outline-empty-grid">
                {MINDMAP_LAYOUTS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className="dp-outline-create-card"
                    data-testid={`outline-create-${item.key}`}
                    onClick={() => onCreateMindmap?.(item.key)}
                  >
                    <span dangerouslySetInnerHTML={{ __html: item.previewSvg }} aria-hidden="true" />
                    <span>{item.name}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            rows.map((row) => {
              const dotColor = row.depth === 0
                ? palette.root.stroke
                : palette.branches[row.branchIdx % palette.branches.length].stroke;
              const isSelected = resolvedActiveId === row.id;
              return (
                <div
                  key={row.id}
                  className={`dp-outline-item${isSelected ? ' is-selected' : ''}`}
                  style={{ paddingLeft: `${8 + Math.min(row.depth, 5) * 16}px` }}
                  onClick={() => setActiveId(row.id)}
                >
                  <span className="dp-outline-node-dot" style={{ backgroundColor: dotColor }} aria-hidden="true" />
                  <input
                    ref={(el) => {
                      if (el) inputRefs.current.set(row.id, el);
                      else inputRefs.current.delete(row.id);
                    }}
                    type="text"
                    className={`dp-outline-input${row.depth === 0 ? ' is-root' : ''}`}
                    data-testid="outline-node-input"
                    data-node-id={row.id}
                    value={typeof draftTexts[row.id] === 'string' ? draftTexts[row.id] : row.text}
                    aria-label={row.depth === 0 ? '中心主题' : `节点 ${row.text}`}
                    onFocus={() => setActiveId(row.id)}
                    onCompositionStart={() => composingRef.current.add(row.id)}
                    onCompositionEnd={(e) => {
                      composingRef.current.delete(row.id);
                      handleInputChange(row.id, e.currentTarget.value, false);
                    }}
                    onChange={(e) => handleInputChange(row.id, e.target.value, Boolean(e.nativeEvent?.isComposing))}
                    onKeyDown={(e) => handleInputKeyDown(row, e)}
                  />
                </div>
              );
            })
          )}
        </div>

        {tree && (
          <div className="dp-outline-footer">
            <button type="button" className="dp-outline-act" data-testid="outline-add-child" onClick={handleAddChild}>+ 子级</button>
            <button type="button" className="dp-outline-act" data-testid="outline-add-sibling" onClick={handleAddSibling}>+ 同级</button>
            <button type="button" className="dp-outline-act" data-testid="outline-indent" disabled={!canIndent} onClick={handleIndent}>缩进</button>
            <button type="button" className="dp-outline-act" data-testid="outline-outdent" disabled={!canOutdent} onClick={handleOutdent}>提升</button>
            <button type="button" className="dp-outline-act is-danger" data-testid="outline-delete" disabled={!canDelete} onClick={handleDelete}>删除</button>
          </div>
        )}
      </aside>
    </>
  );
}
