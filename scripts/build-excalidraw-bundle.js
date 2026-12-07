/**
 * 用 esbuild 把 scripts/excalidraw/entry.jsx 打包成按需加载的原生 ESM 分块产物，
 * 输出到 public/vendor/excalidraw/ 并完整自托管字体目录与 MIT 许可证声明，
 * 保证安卓/鸿蒙离线与内网部署场景零外网 CDN 请求；产物随源码提交以适配 --omit=dev。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public', 'vendor', 'excalidraw');
const FONTS_SRC = path.join(ROOT, 'node_modules', '@excalidraw', 'excalidraw', 'dist', 'prod', 'fonts');
const FONTS_DEST = path.join(OUT_DIR, 'fonts');
const EXCALIDRAW_PACKAGE = require('../node_modules/@excalidraw/excalidraw/package.json');
const EXCALIDRAW_PROD = path.join(ROOT, 'node_modules', '@excalidraw', 'excalidraw', 'dist', 'prod');

const PRESERVED_FILES = new Set(['spike.html']);

function cleanGeneratedArtifacts(outDir) {
  if (!fs.existsSync(outDir)) return;
  for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
    if (PRESERVED_FILES.has(entry.name)) continue;
    const fullPath = path.join(outDir, entry.name);
    fs.rmSync(fullPath, { recursive: true, force: true });
  }
}

function writeNoticesFile(outDir) {
  const pkgs = [
    ['@excalidraw/excalidraw', path.join(ROOT, 'node_modules', '@excalidraw', 'excalidraw', 'package.json')],
    ['@excalidraw/mermaid-to-excalidraw', path.join(ROOT, 'node_modules', '@excalidraw', 'mermaid-to-excalidraw', 'package.json')],
    ['react', path.join(ROOT, 'node_modules', 'react', 'package.json')],
    ['react-dom', path.join(ROOT, 'node_modules', 'react-dom', 'package.json')],
  ];
  const lines = [
    'DumbPad Offline Excalidraw Bundle - Third-Party Notices',
    '=======================================================',
    '',
    'This directory contains bundled ESM artifacts generated from the following',
    'open-source packages. Linked inline legal comments are preserved in *.LEGAL.txt.',
    '',
  ];
  for (const [name, pkgPath] of pkgs) {
    if (!fs.existsSync(pkgPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    lines.push(`- ${name}@${pkg.version} (${pkg.license || 'MIT'})`);
  }
  lines.push('');
  fs.writeFileSync(path.join(outDir, 'NOTICES.txt'), lines.join('\n'), 'utf8');
}

function formatKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function measureStaticEntryClosure(outDir) {
  const visited = new Set();
  const queue = ['entry.js'];
  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    const fullPath = path.join(outDir, file);
    if (!fs.existsSync(fullPath)) continue;
    const source = fs.readFileSync(fullPath, 'utf8');
    for (const match of source.matchAll(/from\s*["']\.\/([^"']+)["']/g)) {
      queue.push(match[1]);
    }
  }
  const zhFile = fs.readdirSync(outDir).find((name) => name.startsWith('zh-CN-') && name.endsWith('.js'));
  if (zhFile) visited.add(zhFile);
  let raw = 0;
  let gzip = 0;
  for (const file of visited) {
    const buf = fs.readFileSync(path.join(outDir, file));
    raw += buf.length;
    gzip += zlib.gzipSync(buf, { level: 9 }).length;
  }
  const cssPath = path.join(outDir, 'entry.css');
  if (fs.existsSync(cssPath)) {
    const cssBuf = fs.readFileSync(cssPath);
    raw += cssBuf.length;
    gzip += zlib.gzipSync(cssBuf, { level: 9 }).length;
  }
  return { raw, gzip };
}

function stampSpikeAssetVersion(outDir) {
  const spikePath = path.join(outDir, 'spike.html');
  const entryJsPath = path.join(outDir, 'entry.js');
  const entryCssPath = path.join(outDir, 'entry.css');
  if (!fs.existsSync(spikePath) || !fs.existsSync(entryJsPath) || !fs.existsSync(entryCssPath)) {
    return;
  }
  const hash = crypto
    .createHash('sha1')
    .update(fs.readFileSync(entryJsPath))
    .update(fs.readFileSync(entryCssPath))
    .digest('hex')
    .slice(0, 8);
  const original = fs.readFileSync(spikePath, 'utf8');
  const updated = original
    .replace(/href="\.\/entry\.css(?:\?v=[0-9a-f]+)?"/, `href="./entry.css?v=${hash}"`)
    .replace(/import\('\.\/entry\.js(?:\?v=[0-9a-f]+)?'\)/, `import('./entry.js?v=${hash}')`);
  if (updated !== original) {
    fs.writeFileSync(spikePath, updated, 'utf8');
  }
}

function summarizeOutputs(outDir) {
  let jsRaw = 0;
  let jsGzip = 0;
  let cssRaw = 0;
  let cssGzip = 0;
  let entryJsRaw = 0;
  let entryJsGzip = 0;
  let fontBytes = 0;
  let fontCount = 0;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      const rel = path.relative(outDir, fullPath).replace(/\\/g, '/');
      const buf = fs.readFileSync(fullPath);
      if (rel.startsWith('fonts/')) {
        fontBytes += buf.length;
        fontCount += 1;
      } else if (rel.endsWith('.js')) {
        const gz = zlib.gzipSync(buf, { level: 9 }).length;
        jsRaw += buf.length;
        jsGzip += gz;
        if (rel === 'entry.js') {
          entryJsRaw = buf.length;
          entryJsGzip = gz;
        }
      } else if (rel.endsWith('.css')) {
        const gz = zlib.gzipSync(buf, { level: 9 }).length;
        cssRaw += buf.length;
        cssGzip += gz;
      }
    }
  }

  walk(outDir);
  const initial = measureStaticEntryClosure(outDir);
  console.log(`Excalidraw bundle built at ${path.relative(ROOT, outDir)}:`);
  console.log(`  entry.js     : ${formatKB(entryJsRaw)} raw / ${formatKB(entryJsGzip)} gzip`);
  console.log(`  initial load : ${formatKB(initial.raw)} raw / ${formatKB(initial.gzip)} gzip (JS closure + zh-CN + CSS)`);
  console.log(`  all JS       : ${formatKB(jsRaw)} raw / ${formatKB(jsGzip)} gzip`);
  console.log(`  CSS          : ${formatKB(cssRaw)} raw / ${formatKB(cssGzip)} gzip`);
  console.log(`  fonts        : ${fontCount} files, ${(fontBytes / (1024 * 1024)).toFixed(2)} MB`);
}

const EXCALIDRAW_PROD_CHUNK_RE = /node_modules[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/]prod[\\/].*\.js$/;
const EXCALIDRAW_PROD_INDEX_RE = /node_modules[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/]prod[\\/]index\.js$/;
const EXCALIDRAW_ELEMENT_INDEX_RE = /node_modules[\\/]@excalidraw[\\/]element[\\/]dist[\\/]prod[\\/]index\.js$/;
const ESM_SH_FALLBACK_RE = /`https:\/\/esm\.sh\/[\s\S]{1,120}?\/dist\/prod\/`/g;

const R0_AUTOSHAPE_TARGET = 'u=t.currentItemRoundness==="round"?{type:Di(r.type)?PE.ADAPTIVE_RADIUS:PE.PROPORTIONAL_RADIUS}:null;switch(r.type){';
const R0_AUTOSHAPE_REPLACEMENT = 'u=t.currentItemRoundness==="round"?{type:Di(r.type)?PE.ADAPTIVE_RADIUS:PE.PROPORTIONAL_RADIUS}:null;let __dpExt=typeof globalThis<"u"&&typeof globalThis.__DUMBPAD_AUTOSHAPE_RECOGNIZE__==="function"?globalThis.__DUMBPAD_AUTOSHAPE_RECOGNIZE__(e,t.zoom.value,r):null;if(__dpExt){if(__dpExt.nativeType){let __dpR=t.currentItemRoundness==="round"?{type:Di(__dpExt.nativeType)?PE.ADAPTIVE_RADIUS:PE.PROPORTIONAL_RADIUS}:null;return _n({type:__dpExt.nativeType,x:__dpExt.x,y:__dpExt.y,width:__dpExt.width,height:__dpExt.height,groupIds:[],angle:0,frameId:E,roundness:__dpR,roughness:t.currentItemRoughness,backgroundColor:t.currentItemBackgroundColor,strokeColor:t.currentItemStrokeColor,fillStyle:t.currentItemFillStyle,opacity:t.currentItemOpacity,strokeStyle:t.currentItemStrokeStyle,strokeWidth:is(__dpExt.nativeType,t.currentItemStrokeWidthKey)})}return io({type:"line",x:__dpExt.x,y:__dpExt.y,width:__dpExt.width,height:__dpExt.height,points:__dpExt.points.map(([__px,__py])=>it(__px,__py)),polygon:!0,groupIds:[],frameId:E,locked:!1,angle:0,roundness:null,roughness:t.currentItemRoughness,backgroundColor:t.currentItemBackgroundColor,strokeColor:t.currentItemStrokeColor,fillStyle:t.currentItemFillStyle,opacity:t.currentItemOpacity,strokeStyle:t.currentItemStrokeStyle,strokeWidth:is("line",t.currentItemStrokeWidthKey)})}switch(r.type){';

const UK_PREVIEW_TARGET = 'if(o&&!Ge(o)){let i=e.state.newElement';
const UK_PREVIEW_REPLACEMENT = 'if(o&&(!Ge(o)||o.polygon)){let i=e.state.newElement';

const FINALIZE_ARROW_TARGET = 't.state.isBindingEnabled&&Rse(n)&&(n=this.maybeUpgradeLineToArrow(n)??n)';
const FINALIZE_ARROW_REPLACEMENT = 't.state.isBindingEnabled&&Rse(n)&&!n.polygon&&(n=this.maybeUpgradeLineToArrow(n)??n)';

const MS_TRIGGER_TARGET = 'Gm(A1.Trigger,{asChild:!0,children:Gm(ee,{className:n9({fillable:a.fillable}),type:"toggle",icon:a.icon,checked:p,disabled:t.every(u=>st(e,u.type)),title:qm(a.title),"aria-label":qm(a.title),"data-testid":n,onSelect:()=>{l(u=>!u),i(r)}})})';
const MS_TRIGGER_REPLACEMENT = 'Gm(A1.Trigger,{asChild:!0,children:Gm(ee,{className:n9("dumbpad-tool-group-trigger",{fillable:a.fillable}),type:"toggle",icon:a.icon,checked:p,disabled:t.every(u=>st(e,u.type)),title:qm(a.title),"aria-label":qm(a.title),"data-testid":n,onSelect:()=>{let __dp=typeof globalThis<"u"&&typeof globalThis.__DUMBPAD_ON_TOOL_GROUP_TRIGGER__==="function"?globalThis.__DUMBPAD_ON_TOOL_GROUP_TRIGGER__({activeToolType:c,groupTypes:t.map(u=>u.type),defaultOption:r,isSubPopoverOpen:s}):null;if(__dp){l(Boolean(__dp.nextSubPopoverOpen));__dp.shouldCallToolChange&&i(r)}else{l(u=>!u),i(r)}}})})';

const MS_OPTION_TARGET = 'onSelect:()=>{e.state.activeTool.type!==u&&(fe("toolbar",u,"ui"),e.setActiveTool({type:u}),i?.(u))}},u))})]})};';
const MS_OPTION_REPLACEMENT = 'onSelect:()=>{e.state.activeTool.type!==u&&(fe("toolbar",u,"ui"),e.setActiveTool({type:u}),i?.(u));if(typeof globalThis<"u"&&typeof globalThis.__DUMBPAD_ON_TOOL_GROUP_OPTION__==="function"){let __dp=globalThis.__DUMBPAD_ON_TOOL_GROUP_OPTION__({optionType:u,groupTypes:t.map(x=>x.type)});__dp&&__dp.closeSubPopover&&l(!1)}}},u))})]})};';

const TOOL_FACTORIES_TARGET = 'eu=po("eraser"),f9=po("frame")';
const TOOL_FACTORIES_REPLACEMENT = 'eu=po("eraser"),f9=po("frame"),dpBf=po("bucketfill"),dpLs=po("laser"),dpSh=({app:e,activeTool:t})=>{let o=["rectangle","diamond","ellipse"].map(a=>({type:a,icon:lt[a].icon,fillable:lt[a].fillable,title:Ji(h(`toolBar.${a}`))})),[r,n]=YX(t.type==="diamond"||t.type==="ellipse"?t.type:"rectangle");KX(()=>{(t.type==="rectangle"||t.type==="diamond"||t.type==="ellipse")&&n(t.type)},[t.type]);let i=o.find(a=>a.type===r)||o[0];return N1(ms,{app:e,options:o,activeTool:t,defaultOption:r,"data-testid":"toolbar-rectangle",onToolChange:a=>{(a==="rectangle"||a==="diamond"||a==="ellipse")&&(n(a),e.setActiveTool({type:a}))},displayedOption:i})}';

const TABLET_TOOLBAR_TARGET = 'Oe(a9,{...p}),Oe(s9,{...p}),Oe(l9,{...p}),Oe(c9,{...p}),Oe(d9,{...p}),l?Oe(ou,{...p}):Oe(p9,{...p}),Oe(jm,{...p}),Oe(m9,{...p}),Oe(eu,{...p}),Oe("div",{className:"App-toolbar__divider",style:{marginLeft:"0.25rem"}}),Oe(fbe,{app:e,activeTool:c,setAppState:o,UIOptions:r})';
const TABLET_TOOLBAR_REPLACEMENT = 'l?Oe(dpSh,{...p}):jd(gbe,{children:[Oe(a9,{...p}),Oe(s9,{...p}),Oe(l9,{...p})]}),Oe(c9,{...p}),Oe(d9,{...p}),l?Oe(ou,{...p}):Oe(p9,{...p}),Oe(jm,{...p}),Oe(m9,{...p}),Oe(eu,{...p}),l&&Oe(dpBf,{...p}),l&&Oe(dpLs,{...p}),Oe("div",{className:"App-toolbar__divider",style:{marginLeft:"0.25rem"}}),Oe(fbe,{app:e,activeTool:c,setAppState:o,UIOptions:r})';

const FBE_TRIGGER_TARGET = '"App-toolbar__extra-tools-trigger--selected":l||c||f||a&&p||u||d||m&&!e.props.isCollaborating}),onToggle:()=>{i(!n),o({openMenu:null,openPopup:null})},title:h("toolBar.extraTools"),children:l?Cn:c?Ir:f?Rn:a&&p?Di:m&&!e.props.isCollaborating?Sr:u?Vl:d?lo:Ri})';
const FBE_TRIGGER_REPLACEMENT = '"App-toolbar__extra-tools-trigger--selected":l||c||f||a&&p||u||a&&d||a&&m&&!e.props.isCollaborating}),onToggle:()=>{i(!n),o({openMenu:null,openPopup:null})},title:h("toolBar.extraTools"),children:l?Cn:c?Ir:f?Rn:a&&p?Di:a&&m&&!e.props.isCollaborating?Sr:u?Vl:a&&d?lo:Ri})';

const FBE_ITEMS_TARGET = 'Oe(re.Item,{onSelect:()=>e.setActiveTool({type:"laser"}),icon:Sr,"data-testid":"toolbar-laser",selected:m,shortcut:jg.K.toLocaleUpperCase(),disabled:st(e,"laser"),children:h("toolBar.laser")}),Oe(re.Item,{onSelect:()=>e.setActiveTool({type:"bucketfill"}),icon:lo,"data-testid":"toolbar-bucketfill",selected:d,shortcut:jg.B.toLocaleUpperCase(),disabled:st(e,"bucketfill"),children:h("toolBar.bucketfill")})';
const FBE_ITEMS_REPLACEMENT = 'a&&Oe(re.Item,{onSelect:()=>e.setActiveTool({type:"laser"}),icon:Sr,"data-testid":"toolbar-laser",selected:m,shortcut:jg.K.toLocaleUpperCase(),disabled:st(e,"laser"),children:h("toolBar.laser")}),a&&Oe(re.Item,{onSelect:()=>e.setActiveTool({type:"bucketfill"}),icon:lo,"data-testid":"toolbar-bucketfill",selected:d,shortcut:jg.B.toLocaleUpperCase(),disabled:st(e,"bucketfill"),children:h("toolBar.bucketfill")})';

function assertSingleReplace(source, target, replacement, label, counter) {
  const count = source.split(target).length - 1;
  if (count !== 1) {
    throw new Error(`Expected 1 match for ${label}, got ${count}`);
  }
  counter.value += 1;
  return source.replace(target, replacement);
}

function createExcalidrawProdPatchPlugin(patchCounters) {
  return {
    name: 'self-host-and-extend-excalidraw',
    setup(buildApi) {
      buildApi.onLoad({ filter: EXCALIDRAW_PROD_CHUNK_RE }, (args) => {
        let source = fs.readFileSync(args.path, 'utf8');
        let changed = false;

        if (ESM_SH_FALLBACK_RE.test(source)) {
          ESM_SH_FALLBACK_RE.lastIndex = 0;
          // Excalidraw's FontFace constructor appends ASSETS_FALLBACK_URL (esm.sh) as a second src url().
          // Chromium evaluates CSP against every url() in FontFace even when the primary self-hosted
          // /vendor/excalidraw/fonts/* URL succeeds, causing 230+ CSP errors and external Perf entries.
          // Point the fallback at the same-origin self-hosted vendor directory instead.
          source = source.replace(
            ESM_SH_FALLBACK_RE,
            '(typeof window<"u"&&window.location&&window.location.origin?window.location.origin+"/vendor/excalidraw/":"/vendor/excalidraw/")'
          );
          changed = true;
        }

        if (EXCALIDRAW_PROD_INDEX_RE.test(args.path)) {
          source = assertSingleReplace(
            source,
            FINALIZE_ARROW_TARGET,
            FINALIZE_ARROW_REPLACEMENT,
            'Patch C (Hf.finalize !n.polygon)',
            patchCounters.finalizeGuard
          );
          source = assertSingleReplace(
            source,
            MS_TRIGGER_TARGET,
            MS_TRIGGER_REPLACEMENT,
            'Patch D (ms group trigger hook)',
            patchCounters.msTrigger
          );
          source = assertSingleReplace(
            source,
            MS_OPTION_TARGET,
            MS_OPTION_REPLACEMENT,
            'Patch E (ms group option hook)',
            patchCounters.msOption
          );
          source = assertSingleReplace(
            source,
            TOOL_FACTORIES_TARGET,
            TOOL_FACTORIES_REPLACEMENT,
            'Patch F1 (tablet dpBf/dpLs/dpSh factories)',
            patchCounters.dpToolFactories
          );
          source = assertSingleReplace(
            source,
            TABLET_TOOLBAR_TARGET,
            TABLET_TOOLBAR_REPLACEMENT,
            'Patch F2a (tablet collapse shapes + promote bucketfill/laser)',
            patchCounters.dpTabletToolbar
          );
          source = assertSingleReplace(
            source,
            FBE_TRIGGER_TARGET,
            FBE_TRIGGER_REPLACEMENT,
            'Patch F2b-trigger (fbe tablet trigger dedup)',
            patchCounters.dpTabletExtraTrigger
          );
          source = assertSingleReplace(
            source,
            FBE_ITEMS_TARGET,
            FBE_ITEMS_REPLACEMENT,
            'Patch F2b-items (fbe tablet items dedup)',
            patchCounters.dpTabletExtraItems
          );
          changed = true;
        }

        return changed ? { contents: source, loader: 'js' } : null;
      });

      buildApi.onLoad({ filter: EXCALIDRAW_ELEMENT_INDEX_RE }, (args) => {
        let source = fs.readFileSync(args.path, 'utf8');
        source = assertSingleReplace(
          source,
          R0_AUTOSHAPE_TARGET,
          R0_AUTOSHAPE_REPLACEMENT,
          'Patch A (r0 extended autoshape hook)',
          patchCounters.r0Hook
        );
        source = assertSingleReplace(
          source,
          UK_PREVIEW_TARGET,
          UK_PREVIEW_REPLACEMENT,
          'Patch B (Uk polygon live preview)',
          patchCounters.ukPreview
        );
        return { contents: source, loader: 'js' };
      });
    },
  };
}

async function build() {
  if (!fs.existsSync(FONTS_SRC)) {
    throw new Error(`Missing Excalidraw fonts directory: ${FONTS_SRC}`);
  }

  const patchCounters = {
    r0Hook: { value: 0 },
    ukPreview: { value: 0 },
    finalizeGuard: { value: 0 },
    msTrigger: { value: 0 },
    msOption: { value: 0 },
    dpToolFactories: { value: 0 },
    dpTabletToolbar: { value: 0 },
    dpTabletExtraTrigger: { value: 0 },
    dpTabletExtraItems: { value: 0 },
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const result = await esbuild.build({
    entryPoints: {
      entry: path.join(__dirname, 'excalidraw', 'entry.jsx'),
      'minimap-worker.chunk': path.join(EXCALIDRAW_PROD, 'minimap-worker.chunk.js'),
      'subset-worker.chunk': path.join(EXCALIDRAW_PROD, 'subset-worker.chunk.js'),
    },
    outdir: OUT_DIR,
    bundle: true,
    format: 'esm',
    splitting: true,
    target: ['es2022'],
    conditions: ['production', 'browser'],
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.IS_PREACT': '"false"',
      __DUMBPAD_EXCALIDRAW_VERSION__: JSON.stringify(EXCALIDRAW_PACKAGE.version),
      __DUMBPAD_EXCALIDRAW_COMMIT__: JSON.stringify(EXCALIDRAW_PACKAGE.gitHead || EXCALIDRAW_PACKAGE.version.split('-').at(-1)),
    },
    minify: true,
    write: false,
    legalComments: 'linked',
    external: ['./fonts/*', '../fonts/*'],
    plugins: [createExcalidrawProdPatchPlugin(patchCounters)],
    logLevel: 'info',
  });

  for (const [name, counter] of Object.entries(patchCounters)) {
    if (counter.value !== 1) {
      throw new Error(`Autoshape patch "${name}" applied ${counter.value} times (expected 1)`);
    }
  }

  const mermaidBridgeResult = await esbuild.build({
    entryPoints: {
      'mermaid-bridge': path.join(__dirname, 'excalidraw', 'mermaid-bridge.js'),
    },
    outdir: OUT_DIR,
    bundle: true,
    format: 'esm',
    splitting: false,
    target: ['es2022'],
    conditions: ['production', 'browser'],
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    minify: true,
    write: false,
    legalComments: 'linked',
    logLevel: 'info',
  });

  const allOutputFiles = [...result.outputFiles, ...mermaidBridgeResult.outputFiles];
  const esmLeaks = allOutputFiles
    .filter((file) => file.path.endsWith('.js') && file.text.includes('esm.sh'))
    .map((file) => path.basename(file.path));
  if (esmLeaks.length > 0) {
    throw new Error(`Unexpected esm.sh fallback left in: ${esmLeaks.join(', ')}`);
  }

  cleanGeneratedArtifacts(OUT_DIR);
  for (const file of allOutputFiles) fs.writeFileSync(file.path, file.contents);

  fs.cpSync(FONTS_SRC, FONTS_DEST, { recursive: true });
  writeNoticesFile(OUT_DIR);
  stampSpikeAssetVersion(OUT_DIR);
  summarizeOutputs(OUT_DIR);
}

build().catch((error) => {
  console.error(error);
  process.exit(1);
});
