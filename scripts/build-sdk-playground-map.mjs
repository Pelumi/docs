#!/usr/bin/env node
// Regenerate sdk-playground-map.js (Node) and sdk-playground-map-python.js (Python) from each
// SDK's installed source. Each SDK method's doc comment starts with `VERB /path`; each
// playground deep-links with `#resource.method` (see sdk-playground/public/playground.js's
// `key()`). This script maps "VERB /path" (openapi.json's own path syntax, e.g.
// "{subAccountId}") to "resource.method" so the docs site can build a playground URL for
// whichever endpoint it's showing, read straight off the DOM at runtime (see
// try-it-dropdown.js) with no per-page config.
//
// Re-run whenever a playground's SDK dependency bumps:
//   node scripts/build-sdk-playground-map.mjs [node-sdk-playground-repo] [python-sdk-playground-repo]

import { readFileSync, writeFileSync, existsSync, globSync } from 'node:fs';
import { join } from 'node:path';

const nodePlaygroundRepo = process.argv[2] ?? '../Tryouts/Node/sdk-playground';
const pythonPlaygroundRepo = process.argv[3] ?? '../Python/sdk-playground';

function writeMap(outName, map, label) {
  const outPath = join(import.meta.dirname, '..', outName);
  const globalName = outName === 'sdk-playground-map.js'
    ? '__nombaSdkPlaygroundMap'
    : '__nombaSdkPlaygroundMapPython';
  // Mintlify's static server only serves files referenced in docs.json's "scripts" — a plain
  // .json at the repo root 404s — so each map ships as a script that sets a global, loaded
  // before try-it-dropdown.js (see docs.json).
  writeFileSync(outPath, `window.${globalName} = ${JSON.stringify(map, null, 2)};\n`);
  console.log(`Wrote ${Object.keys(map).length} ${label} endpoint mappings to ${outPath}`);
}

function buildNodeMap(playgroundRepo) {
  const sdkDir = join(playgroundRepo, 'node_modules/@nomba/node-sdk/dist');
  const nombaDts = join(sdkDir, 'nomba.d.ts');
  if (!existsSync(nombaDts)) {
    console.error(`Can't find ${nombaDts}. Pass the Node sdk-playground repo path as the first argument.`);
    return null;
  }

  // resource property -> interface name, e.g. "checkout" -> "ICheckoutService"
  const propToInterface = new Map();
  for (const m of readFileSync(nombaDts, 'utf8').matchAll(/readonly (\w+): (I\w+);/g)) {
    propToInterface.set(m[1], m[2]);
  }

  // interface name -> its .d.ts file, by scanning interfaces/**
  const interfaceFiles = globSync(join(sdkDir, 'interfaces/**/*.d.ts'));
  const interfaceToFile = new Map();
  for (const file of interfaceFiles) {
    const m = readFileSync(file, 'utf8').match(/export interface (I\w+)/);
    if (m) interfaceToFile.set(m[1], file);
  }

  const map = {};

  for (const [resource, iface] of propToInterface) {
    const file = interfaceToFile.get(iface);
    if (!file) continue;
    const src = readFileSync(file, 'utf8');

    // Each method: a /** ... */ doc block immediately followed by `methodName(` or `methodName<R = ...>(`.
    for (const m of src.matchAll(/\/\*\*([\s\S]*?)\*\/\s*(\w+)(?:<[^(]*>)?\(/g)) {
      const [, doc, method] = m;
      const endpoint = doc.match(/`(GET|POST|PUT|DELETE|PATCH)\s+([^`]+)`/);
      if (!endpoint) continue;
      map[`${endpoint[1]} ${endpoint[2]}`] = `${resource}.${method}`;
    }
  }

  // client.* methods (issueToken/refreshToken/revokeToken), documented directly on Nomba itself.
  for (const m of readFileSync(nombaDts, 'utf8').matchAll(/\/\*\*([\s\S]*?)\*\/\s*(\w+)\(/g)) {
    const [, doc, method] = m;
    if (!['issueToken', 'refreshToken', 'revokeToken'].includes(method)) continue;
    const endpoint = doc.match(/`(GET|POST|PUT|DELETE|PATCH)\s+([^`]+)`/);
    if (!endpoint) continue;
    map[`${endpoint[1]} ${endpoint[2]}`] = `client.${method}`;
  }

  return map;
}

// Python's docstring sits AFTER the `def name(...):` line (unlike Node's JSDoc, which leads).
// A signature can span several lines (nested `Unpack[...]`/`Callable[[...], ...]` annotations),
// so find where it ends by tracking paren balance rather than assuming one line.
function extractPythonMethods(src) {
  const lines = src.split('\n');
  const methods = [];

  for (let i = 0; i < lines.length; i++) {
    const defMatch = lines[i].match(/^\s*(?:async\s+)?def\s+(\w+)\s*\(/);
    if (!defMatch) continue;

    let balance = 0;
    let sigEnd = -1;
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === '(') balance++;
        else if (ch === ')') balance--;
      }
      if (balance === 0 && lines[j].trim().endsWith(':')) { sigEnd = j; break; }
    }
    if (sigEnd === -1) continue;

    let k = sigEnd + 1;
    while (k < lines.length && lines[k].trim() === '') k++;
    const docStart = k < lines.length ? lines[k].trim().match(/^[rRbBuU]?("""|''')/) : null;
    if (!docStart) continue;

    const quote = docStart[1];
    const afterOpen = lines[k].trim().slice(docStart[0].length);
    let doc;
    if (afterOpen.includes(quote)) {
      doc = afterOpen.slice(0, afterOpen.indexOf(quote));
    } else {
      const parts = [afterOpen];
      for (let m = k + 1; m < lines.length; m++) {
        if (lines[m].includes(quote)) {
          parts.push(lines[m].slice(0, lines[m].indexOf(quote)));
          break;
        }
        parts.push(lines[m]);
      }
      doc = parts.join('\n');
    }

    methods.push({ method: defMatch[1], doc });
  }

  return methods;
}

function buildPythonMap(playgroundRepo) {
  const nombaDirs = globSync(join(playgroundRepo, '.venv/lib/python3.*/site-packages/nomba'));
  const nombaDir = nombaDirs[0];
  if (!nombaDir || !existsSync(join(nombaDir, 'client.py'))) {
    console.error(`Can't find an installed nomba package under ${playgroundRepo}/.venv. Pass the Python sdk-playground repo path as the second argument.`);
    return null;
  }

  const clientSrc = readFileSync(join(nombaDir, 'client.py'), 'utf8');

  // resource attribute -> class name, e.g. "transfers" -> "Transfers" (from `self.transfers = Transfers(...)`)
  const resourceToClass = new Map();
  for (const m of clientSrc.matchAll(/self\.(\w+)\s*=\s*(\w+)\(/g)) {
    if (m[1] === '_http') continue;
    resourceToClass.set(m[1], m[2]);
  }

  // class name -> its service.py file, by scanning every service.py under the package
  const classToFile = new Map();
  for (const file of globSync(join(nombaDir, '**/service.py'))) {
    const m = readFileSync(file, 'utf8').match(/^class (\w+)/m);
    if (m) classToFile.set(m[1], file);
  }

  const endpointPattern = /`{1,2}(GET|POST|PUT|DELETE|PATCH)\s+([^`]+?)`{1,2}/;
  const map = {};

  for (const [resource, className] of resourceToClass) {
    const file = classToFile.get(className);
    if (!file) continue;
    for (const { method, doc } of extractPythonMethods(readFileSync(file, 'utf8'))) {
      const endpoint = doc.match(endpointPattern);
      if (!endpoint) continue;
      map[`${endpoint[1]} ${endpoint[2]}`] = `${resource}.${method}`;
    }
  }

  // client.* methods (issue_token/refresh_token/revoke_token), documented directly on Nomba itself.
  for (const { method, doc } of extractPythonMethods(clientSrc)) {
    if (!['issue_token', 'refresh_token', 'revoke_token'].includes(method)) continue;
    const endpoint = doc.match(endpointPattern);
    if (!endpoint) continue;
    map[`${endpoint[1]} ${endpoint[2]}`] = `client.${method}`;
  }

  return map;
}

const nodeMap = buildNodeMap(nodePlaygroundRepo);
if (nodeMap) writeMap('sdk-playground-map.js', nodeMap, 'Node');

const pythonMap = buildPythonMap(pythonPlaygroundRepo);
if (pythonMap) writeMap('sdk-playground-map-python.js', pythonMap, 'Python');

if (!nodeMap && !pythonMap) process.exit(1);
