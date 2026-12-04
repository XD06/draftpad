const assert = require('node:assert/strict');

async function main() {
  const { createTouchToolDisclosureState, CONFIGURABLE_TOOL_TYPES } = await import(
    '../scripts/excalidraw/touch-tool-disclosure.js'
  );
  const { getToolConfigSchema, BUCKETFILL_COLOR_SWATCHES } = await import(
    '../scripts/excalidraw/touch-tool-config.js'
  );

  assert.equal(CONFIGURABLE_TOOL_TYPES.has('freedraw'), true);
  assert.equal(CONFIGURABLE_TOOL_TYPES.has('autoshape'), true);
  assert.equal(CONFIGURABLE_TOOL_TYPES.has('eraser'), false);
  assert.equal(CONFIGURABLE_TOOL_TYPES.has('hand'), false);

  const freedrawSchema = getToolConfigSchema('freedraw');
  assert.equal(freedrawSchema.pressure, true);
  assert.equal(freedrawSchema.strokeWidth, true);
  const arrowSchema = getToolConfigSchema('arrow');
  assert.equal(arrowSchema.arrowType, true);
  assert.equal(arrowSchema.arrowheads, true);
  const textSchema = getToolConfigSchema('text');
  assert.equal(textSchema.text, true);
  const bucketSchema = getToolConfigSchema('bucketfill');
  assert.equal(bucketSchema.allowTransparentBg, false);
  assert.equal(BUCKETFILL_COLOR_SWATCHES.includes('transparent'), false);

  const s = createTouchToolDisclosureState('selection');
  assert.deepEqual(s.getSnapshot(), {
    activeToolType: 'selection',
    toolConfigOpen: false,
    subToolPopoverOpen: false,
    justPickedSubTool: false,
    hasSelection: false,
    hasDedicatedToolbarButton: true,
    nativeStyleBarVisible: false,
    styleActionsVisible: false,
  });

  // 1. Tap 1 on inactive group (freedraw/autoshape): opens sub-tools, keeps unified config & native style bar closed
  const tap1 = s.onGroupTrigger({
    activeToolType: 'selection',
    groupTypes: ['freedraw', 'autoshape'],
    defaultOption: 'freedraw',
    isSubPopoverOpen: false,
  });
  assert.equal(tap1.nextSubPopoverOpen, true);
  assert.equal(tap1.shouldCallToolChange, true);
  assert.equal(tap1.toolConfigOpen, false);
  assert.equal(tap1.nativeStyleBarVisible, false);
  assert.equal(tap1.styleActionsVisible, false);

  // External activeTool update for same tool triggered by setActiveTool inside ms must NOT close popover
  const extSame = s.onToolChangedExternally('freedraw', { hasDedicatedToolbarButton: true });
  assert.equal(s.getSnapshot().subToolPopoverOpen, true);
  assert.equal(extSame.toolConfigOpen, false);
  assert.equal(extSame.styleActionsVisible, false);

  // 2. Tap 2 on active group while sub-tools are open: closes sub-tools and opens unified tool config popover (native bar stays hidden)
  const tap2 = s.onGroupTrigger({
    activeToolType: 'freedraw',
    groupTypes: ['freedraw', 'autoshape'],
    defaultOption: 'freedraw',
    isSubPopoverOpen: true,
  });
  assert.equal(tap2.nextSubPopoverOpen, false);
  assert.equal(tap2.shouldCallToolChange, false);
  assert.equal(tap2.toolConfigOpen, true);
  assert.equal(tap2.nativeStyleBarVisible, false);
  assert.equal(tap2.styleActionsVisible, false);

  // 3. Tap 3 while tool config is open: collapses tool config cleanly
  const tap3 = s.onGroupTrigger({
    activeToolType: 'freedraw',
    groupTypes: ['freedraw', 'autoshape'],
    defaultOption: 'freedraw',
    isSubPopoverOpen: false,
  });
  assert.equal(tap3.nextSubPopoverOpen, false);
  assert.equal(tap3.toolConfigOpen, false);
  assert.equal(tap3.styleActionsVisible, false);

  // 4. Tap 4 when both closed reopens sub-tools
  const tap4 = s.onGroupTrigger({
    activeToolType: 'freedraw',
    groupTypes: ['freedraw', 'autoshape'],
    defaultOption: 'freedraw',
    isSubPopoverOpen: false,
  });
  assert.equal(tap4.nextSubPopoverOpen, true);
  assert.equal(tap4.styleActionsVisible, false);

  // 5. Picking a sub-tool inside popover closes popover without opening config; next tap goes straight to unified config
  const opt = s.onGroupOptionSelect({ optionType: 'autoshape' });
  assert.equal(opt.closeSubPopover, true);
  assert.equal(opt.toolConfigOpen, false);
  assert.equal(opt.styleActionsVisible, false);
  const tapAfterOpt = s.onGroupTrigger({
    activeToolType: 'autoshape',
    groupTypes: ['freedraw', 'autoshape'],
    defaultOption: 'autoshape',
    isSubPopoverOpen: false,
  });
  assert.equal(tapAfterOpt.nextSubPopoverOpen, false);
  assert.equal(tapAfterOpt.toolConfigOpen, true);
  assert.equal(tapAfterOpt.nativeStyleBarVisible, false);

  // 6. Post-stroke regression (problem 2): using configurable tool on canvas closes popup AND keeps re-tap ready to open config directly across repeated strokes
  s.onCanvasPointerDown();
  assert.equal(s.getSnapshot().toolConfigOpen, false);
  assert.equal(s.getSnapshot().justPickedSubTool, true);
  const reTapAfterStroke1 = s.onGroupTrigger({
    activeToolType: 'autoshape',
    groupTypes: ['freedraw', 'autoshape'],
    defaultOption: 'autoshape',
    isSubPopoverOpen: false,
  });
  assert.equal(reTapAfterStroke1.nextSubPopoverOpen, false);
  assert.equal(reTapAfterStroke1.toolConfigOpen, true, 're-tapping active tool after stroke 1 must open config');

  // Switch sub-tool directly inside unified config panel keeps panel open
  const sw = s.onSwitchToolInConfig('freedraw');
  assert.equal(s.getSnapshot().activeToolType, 'freedraw');
  assert.equal(sw.toolConfigOpen, true);

  s.onCanvasPointerDown();
  assert.equal(s.getSnapshot().toolConfigOpen, false);
  assert.equal(s.getSnapshot().justPickedSubTool, true);
  const reTapAfterStroke2 = s.onGroupTrigger({
    activeToolType: 'freedraw',
    groupTypes: ['freedraw', 'autoshape'],
    defaultOption: 'freedraw',
    isSubPopoverOpen: false,
  });
  assert.equal(reTapAfterStroke2.toolConfigOpen, true, 're-tapping active tool after stroke 2 must open config');
  s.closeToolConfig();
  assert.equal(s.getSnapshot().toolConfigOpen, false);

  // 7. Single tool (tablet rectangle / phone text): 1st tap selects with config closed; 2nd toggles config open; 3rd closes
  const r1 = s.onSingleToolTap({ tappedToolType: 'rectangle', currentActiveToolType: 'freedraw' });
  assert.equal(r1.toolConfigOpen, false);
  assert.equal(r1.styleActionsVisible, false);
  const r2 = s.onSingleToolTap({ tappedToolType: 'rectangle', currentActiveToolType: 'rectangle' });
  assert.equal(r2.toolConfigOpen, true);
  assert.equal(r2.nativeStyleBarVisible, false);
  const r3 = s.onSingleToolTap({ tappedToolType: 'rectangle', currentActiveToolType: 'rectangle' });
  assert.equal(r3.toolConfigOpen, false);
  assert.equal(r3.styleActionsVisible, false);

  // Non-configurable tool (eraser): tapping twice does not open config or style actions
  s.onSingleToolTap({ tappedToolType: 'eraser', currentActiveToolType: 'rectangle' });
  const e2 = s.onSingleToolTap({ tappedToolType: 'eraser', currentActiveToolType: 'eraser' });
  assert.equal(e2.toolConfigOpen, false);
  assert.equal(e2.styleActionsVisible, false);

  // 8. Extra-menu-only tool (bucketfill, no dedicated toolbar button) opens unified config immediately;
  //    closing unified config falls back to exposing native compact style strip so fill stays reachable.
  const bf = s.onToolChangedExternally('bucketfill', { hasDedicatedToolbarButton: false });
  assert.equal(bf.toolConfigOpen, true);
  assert.equal(bf.nativeStyleBarVisible, false);
  const bfClosed = s.closeToolConfig();
  assert.equal(bfClosed.toolConfigOpen, false);
  assert.equal(bfClosed.nativeStyleBarVisible, true);

  // 9. Selection reveals native style actions, EXCEPT when user opens selection/lasso sub-tools or unified tool config
  s.onSingleToolTap({ tappedToolType: 'selection', currentActiveToolType: 'bucketfill' });
  s.onSelectionChanged(1);
  assert.equal(s.getSnapshot().nativeStyleBarVisible, true);
  const selPop = s.onGroupTrigger({
    activeToolType: 'selection',
    groupTypes: ['selection', 'lasso'],
    defaultOption: 'selection',
    isSubPopoverOpen: false,
  });
  assert.equal(selPop.nextSubPopoverOpen, true);
  assert.equal(selPop.nativeStyleBarVisible, false, 'style bar must hide underneath open selection/lasso popover');
  const selOpt = s.onGroupOptionSelect({ optionType: 'lasso' });
  assert.equal(selOpt.nativeStyleBarVisible, true);
  s.onSelectionChanged(0);
  assert.equal(s.getSnapshot().nativeStyleBarVisible, false);

  console.log('Excalidraw touch two-stage tool disclosure unit tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
