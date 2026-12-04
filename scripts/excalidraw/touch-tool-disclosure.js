/**
 * DumbPad Stage 0 移动端 / 平板端工具两段式展开状态机（纯 JS、零运行时依赖）：
 * 第 1 次点击工具切换工具并按需展开子工具选择浮条（不弹出下方配置栏防遮挡），
 * 第 2 次点击或绘制后再次点击同工具时收起子工具并展开一体化工具配置浮窗。
 */

export const CONFIGURABLE_TOOL_TYPES = new Set([
  'freedraw',
  'autoshape',
  'rectangle',
  'diamond',
  'ellipse',
  'arrow',
  'line',
  'text',
  'stickynote',
  'bucketfill',
  'frame',
]);

export function createTouchToolDisclosureState(initialToolType = 'selection') {
  let activeToolType = initialToolType || 'selection';
  let toolConfigOpen = false;
  let subToolPopoverOpen = false;
  let justPickedSubTool = false;
  let hasSelection = false;
  let hasDedicatedToolbarButton = true;

  function isToolConfigOpen() {
    if (subToolPopoverOpen) return false;
    return Boolean(toolConfigOpen && CONFIGURABLE_TOOL_TYPES.has(activeToolType));
  }

  function isNativeStyleBarVisible() {
    // Hard anti-overlap invariant: never expose native style row underneath sub-tool popover or unified config popover
    if (subToolPopoverOpen || isToolConfigOpen()) return false;
    return Boolean(
      hasSelection
      || (!hasDedicatedToolbarButton && CONFIGURABLE_TOOL_TYPES.has(activeToolType))
    );
  }

  function getSnapshot() {
    const nativeStyleBarVisible = isNativeStyleBarVisible();
    return {
      activeToolType,
      toolConfigOpen: isToolConfigOpen(),
      subToolPopoverOpen,
      justPickedSubTool,
      hasSelection,
      hasDedicatedToolbarButton,
      nativeStyleBarVisible,
      styleActionsVisible: nativeStyleBarVisible,
    };
  }

  function onGroupTrigger({ activeToolType: currentTool, groupTypes = [], defaultOption = null, isSubPopoverOpen = false } = {}) {
    if (currentTool) activeToolType = currentTool;
    hasDedicatedToolbarButton = true;
    const wasInGroup = Array.isArray(groupTypes) && groupTypes.includes(activeToolType);
    const configurable = CONFIGURABLE_TOOL_TYPES.has(activeToolType);

    if (!wasInGroup) {
      activeToolType = defaultOption || groupTypes[0] || activeToolType;
      toolConfigOpen = false;
      subToolPopoverOpen = true;
      justPickedSubTool = false;
      return {
        nextSubPopoverOpen: true,
        shouldCallToolChange: true,
        toolConfigOpen: false,
        nativeStyleBarVisible: isNativeStyleBarVisible(),
        styleActionsVisible: isNativeStyleBarVisible(),
      };
    }

    if (isSubPopoverOpen || subToolPopoverOpen) {
      subToolPopoverOpen = false;
      justPickedSubTool = false;
      toolConfigOpen = configurable;
      return {
        nextSubPopoverOpen: false,
        shouldCallToolChange: false,
        toolConfigOpen: isToolConfigOpen(),
        nativeStyleBarVisible: isNativeStyleBarVisible(),
        styleActionsVisible: isNativeStyleBarVisible(),
      };
    }

    if (toolConfigOpen) {
      toolConfigOpen = false;
      subToolPopoverOpen = false;
      justPickedSubTool = false;
      return {
        nextSubPopoverOpen: false,
        shouldCallToolChange: false,
        toolConfigOpen: false,
        nativeStyleBarVisible: isNativeStyleBarVisible(),
        styleActionsVisible: isNativeStyleBarVisible(),
      };
    }

    if (justPickedSubTool && configurable) {
      justPickedSubTool = false;
      toolConfigOpen = true;
      subToolPopoverOpen = false;
      return {
        nextSubPopoverOpen: false,
        shouldCallToolChange: false,
        toolConfigOpen: true,
        nativeStyleBarVisible: isNativeStyleBarVisible(),
        styleActionsVisible: isNativeStyleBarVisible(),
      };
    }

    justPickedSubTool = false;
    toolConfigOpen = false;
    subToolPopoverOpen = true;
    return {
      nextSubPopoverOpen: true,
      shouldCallToolChange: false,
      toolConfigOpen: false,
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function onGroupOptionSelect({ optionType } = {}) {
    if (optionType) activeToolType = optionType;
    hasDedicatedToolbarButton = true;
    subToolPopoverOpen = false;
    toolConfigOpen = false;
    justPickedSubTool = CONFIGURABLE_TOOL_TYPES.has(activeToolType);
    return {
      closeSubPopover: true,
      toolConfigOpen: false,
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function onSingleToolTap({ tappedToolType, currentActiveToolType } = {}) {
    const current = currentActiveToolType || activeToolType;
    hasDedicatedToolbarButton = true;
    subToolPopoverOpen = false;
    justPickedSubTool = false;
    if (tappedToolType === current && CONFIGURABLE_TOOL_TYPES.has(tappedToolType)) {
      toolConfigOpen = !toolConfigOpen;
    } else {
      activeToolType = tappedToolType || activeToolType;
      toolConfigOpen = false;
    }
    return {
      toolConfigOpen: isToolConfigOpen(),
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function onSwitchToolInConfig(nextToolType) {
    if (nextToolType) activeToolType = nextToolType;
    hasDedicatedToolbarButton = true;
    subToolPopoverOpen = false;
    justPickedSubTool = false;
    toolConfigOpen = CONFIGURABLE_TOOL_TYPES.has(activeToolType);
    return {
      toolConfigOpen: isToolConfigOpen(),
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function closeToolConfig() {
    subToolPopoverOpen = false;
    toolConfigOpen = false;
    justPickedSubTool = false;
    return {
      toolConfigOpen: false,
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function onCanvasPointerDown() {
    subToolPopoverOpen = false;
    toolConfigOpen = false;
    // After using a configurable tool on canvas, re-tapping that active tool opens its config panel directly
    justPickedSubTool = CONFIGURABLE_TOOL_TYPES.has(activeToolType);
    return {
      toolConfigOpen: false,
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function onOverlayOpened() {
    subToolPopoverOpen = false;
    toolConfigOpen = false;
    justPickedSubTool = false;
    return {
      toolConfigOpen: false,
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function onToolChangedExternally(nextToolType, { hasDedicatedToolbarButton: nextDedicated = true } = {}) {
    if (!nextToolType) {
      return {
        toolConfigOpen: isToolConfigOpen(),
        nativeStyleBarVisible: isNativeStyleBarVisible(),
        styleActionsVisible: isNativeStyleBarVisible(),
      };
    }
    if (nextToolType === activeToolType) {
      hasDedicatedToolbarButton = Boolean(nextDedicated);
      return {
        toolConfigOpen: isToolConfigOpen(),
        nativeStyleBarVisible: isNativeStyleBarVisible(),
        styleActionsVisible: isNativeStyleBarVisible(),
      };
    }
    activeToolType = nextToolType;
    hasDedicatedToolbarButton = Boolean(nextDedicated);
    subToolPopoverOpen = false;
    justPickedSubTool = false;
    toolConfigOpen = !hasDedicatedToolbarButton && CONFIGURABLE_TOOL_TYPES.has(nextToolType);
    return {
      toolConfigOpen: isToolConfigOpen(),
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  function onSelectionChanged(selectedCount) {
    hasSelection = Number(selectedCount) > 0;
    return {
      toolConfigOpen: isToolConfigOpen(),
      nativeStyleBarVisible: isNativeStyleBarVisible(),
      styleActionsVisible: isNativeStyleBarVisible(),
    };
  }

  return {
    onGroupTrigger,
    onGroupOptionSelect,
    onSingleToolTap,
    onSwitchToolInConfig,
    closeToolConfig,
    onCanvasPointerDown,
    onOverlayOpened,
    onToolChangedExternally,
    onSelectionChanged,
    isToolConfigOpen,
    isNativeStyleBarVisible,
    isStyleActionsVisible: isNativeStyleBarVisible,
    getSnapshot,
  };
}
